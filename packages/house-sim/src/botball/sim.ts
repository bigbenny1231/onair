/**
 * Botball: two teams of two robot cars and a ball on a walled pitch, simulated with Rapier 2D
 * (deterministic build) on a fixed 60 Hz tick. Everything that affects play lives in the Rapier
 * world plus the small GameState below, and both go into a snapshot, so a window can be re-run
 * bit for bit from its initial state in Node or a browser.
 */
import RAPIER from "@dimforge/rapier2d-deterministic-compat";
import { ByteWriter, fromBase64, sha256, toBase64 } from "../bytes.ts";
import { clamp, dcos, dsin, len, PI } from "../dmath.ts";
import { Prng } from "../prng.ts";
import { CARD_IDS, CARDS, cardIndex, type CardId, type CardParams } from "./cards.ts";
import { botballRulesFor, type BotballRules } from "./rules.ts";
import { SIM_VERSION } from "../config.ts";

/* ---------------- Arena (metres) ---------------- */
export const ARENA = {
  halfLength: 20,
  halfWidth: 12,
  goalHalfWidth: 2.15,
  goalDepth: 2.2,
  wall: 1,
  ballRadius: 0.55,
  carHalfLength: 0.9,
  carHalfWidth: 0.5,
} as const;

export const DT = 1 / 60;
const KICKOFF_PAUSE = 60;
const KICK_COOLDOWN = 24;
const BALL_DENSITY = 0.6;
const CAR_DENSITY = 2;
const ACCEL = 34; // m/s^2 at full throttle
const STALL_TICKS = 150;
/**
 * Corner zone (0.1.1 corner referee): the last 3 m of the pitch in both x and y. The corner wedges cut the tip off,
 * so a ball pinned against a wedge (about |x| 18.3, |y| 10.5) or along either wall next to it is inside; a ball
 * merely rolling past crosses the zone in well under a second, far short of STALL_TICKS.
 */
const CORNER_X = ARENA.halfLength - 3;
const CORNER_Y = ARENA.halfWidth - 3;
const STUCK_TICKS = 40;
const REVERSE_TICKS = 28;

export const TEAM_NAMES = ["Red", "Blue"] as const;
export type Team = 0 | 1;

let rapierReady: Promise<void> | null = null;
/** Load the Rapier wasm once (compat build: wasm inlined as base64). */
export function initPhysics(): Promise<void> {
  if (!rapierReady) rapierReady = RAPIER.init();
  return rapierReady;
}

export interface BotballStats {
  goals: [number, number];
  shots: [number, number];
  kicks: [number, number];
  /** Ticks with each team as last touch. */
  possession: [number, number];
  /** Ticks the ball spends in Red's half (x < 0) and Blue's half (x >= 0). */
  half: [number, number];
}

export interface GameState {
  tick: number;
  score: [number, number];
  cards: [CardId, CardId];
  pause: number;
  lastTouch: -1 | 0 | 1;
  cooldowns: [number, number, number, number];
  rng: [number, number, number, number];
  stats: BotballStats;
  /** Car index of each team's last kicker (credited with goals). */
  lastKicker: [number, number];
  /** Ticks the ball has been nearly still; the referee frees it at STALL_TICKS. */
  stall: number;
  /** Per car: ticks spent pushing without moving, and ticks left of a reverse-out manoeuvre. */
  stuck: [number, number, number, number];
  reverse: [number, number, number, number];
  handles: { ball: number; cars: [number, number, number, number] };
}

export interface BotballSnapshot {
  v: 1;
  world: string; // base64 Rapier snapshot
  game: GameState;
}

export type BotballEvent =
  | { kind: "goal"; tick: number; team: Team; car: number; score: [number, number] }
  | { kind: "shot"; tick: number; team: Team; car: number; distance: number }
  | { kind: "clear"; tick: number; team: Team; car: number }
  | { kind: "kickoff"; tick: number }
  | { kind: "free"; tick: number }
  | { kind: "card"; tick: number; team: Team; card: CardId };

export interface BodyFrame {
  x: number;
  y: number;
  a: number;
}

/** Compact frame for the WebSocket feed and the renderer: ball then four cars. */
export interface BotballFrame {
  tick: number;
  ball: BodyFrame;
  cars: [BodyFrame, BodyFrame, BodyFrame, BodyFrame];
  score: [number, number];
  pause: number;
}

const emptyStats = (): BotballStats => ({ goals: [0, 0], shots: [0, 0], kicks: [0, 0], possession: [0, 0], half: [0, 0] });

export class BotballSim {
  world: RAPIER.World;
  game: GameState;
  private rng: Prng;
  /** The rule set this sim plays under; chosen by the caller from the committed sim version, never stored in a snapshot. */
  readonly rules: Readonly<BotballRules>;
  events: BotballEvent[] = [];

  private constructor(world: RAPIER.World, game: GameState, rules: Readonly<BotballRules>) {
    this.rules = rules;
    this.world = world;
    this.world.timestep = DT;
    this.game = game;
    this.rng = new Prng(game.rng);
  }

  /**
   * A fresh match at kickoff. `seed` only fills the PRNG until the first window reseeds it. `rules` defaults to the
   * live sim version's (SIM_VERSION); verify() passes the rules of the version a bundle committed.
   */
  static create(seed: Uint8Array = new Uint8Array(32), rules: Readonly<BotballRules> = LIVE_RULES): BotballSim {
    const world = new RAPIER.World({ x: 0, y: 0 });
    buildArena(world);
    const ball = world.createRigidBody(
      RAPIER.RigidBodyDesc.dynamic().setLinearDamping(0.3).setAngularDamping(1.5).setCcdEnabled(true),
    );
    world.createCollider(RAPIER.ColliderDesc.ball(ARENA.ballRadius).setDensity(BALL_DENSITY).setRestitution(0.82).setFriction(0.2), ball);
    const cars: number[] = [];
    for (let i = 0; i < 4; i++) {
      const body = world.createRigidBody(RAPIER.RigidBodyDesc.dynamic().setLinearDamping(1.2).setAngularDamping(8).setCcdEnabled(true));
      world.createCollider(
        RAPIER.ColliderDesc.cuboid(ARENA.carHalfLength, ARENA.carHalfWidth).setDensity(CAR_DENSITY).setRestitution(0.35).setFriction(0.4),
        body,
      );
      cars.push(body.handle);
    }
    const game: GameState = {
      tick: 0,
      score: [0, 0],
      cards: ["press", "press"],
      pause: KICKOFF_PAUSE,
      lastTouch: -1,
      cooldowns: [0, 0, 0, 0],
      rng: Prng.fromSeed(seed).state(),
      stats: emptyStats(),
      lastKicker: [0, 2],
      stall: 0,
      stuck: [0, 0, 0, 0],
      reverse: [0, 0, 0, 0],
      handles: { ball: ball.handle, cars: cars as [number, number, number, number] },
    };
    const sim = new BotballSim(world, game, rules);
    sim.resetKickoff();
    return sim;
  }

  /**
   * Snapshots are the same under every rule set, so a snapshot taken under 0.1.0 (the live runner's saved state)
   * restores into a sim playing 0.1.1 and the other way round; `rules` decides how play continues from it.
   */
  static restore(snap: BotballSnapshot, rules: Readonly<BotballRules> = LIVE_RULES): BotballSim {
    if (snap.v !== 1) throw new Error("unknown Botball snapshot version");
    const world = RAPIER.World.restoreSnapshot(fromBase64(snap.world));
    if (!world) throw new Error("Rapier could not restore the snapshot");
    return new BotballSim(world, structuredClone(snap.game), rules);
  }

  snapshot(): BotballSnapshot {
    this.game.rng = this.rng.state();
    return { v: 1, world: toBase64(this.world.takeSnapshot()), game: structuredClone(this.game) };
  }

  /** Reseed the jitter PRNG with fresh window entropy. */
  reseed(entropy: Uint8Array): void {
    this.rng = Prng.fromSeed(entropy);
    this.game.rng = this.rng.state();
  }

  setCard(team: Team, card: CardId): void {
    this.game.cards[team] = card;
    this.events.push({ kind: "card", tick: this.game.tick, team, card });
  }

  private ball(): RAPIER.RigidBody {
    return this.world.getRigidBody(this.game.handles.ball);
  }

  private car(i: number): RAPIER.RigidBody {
    return this.world.getRigidBody(this.game.handles.cars[i]!);
  }

  resetKickoff(): void {
    const b = this.ball();
    b.setTranslation({ x: 0, y: 0 }, true);
    b.setLinvel({ x: 0, y: 0 }, true);
    b.setAngvel(0, true);
    const spots: [number, number, number][] = [
      [-5, 1.5, 0],
      [-13, -1.5, 0],
      [5, -1.5, PI],
      [13, 1.5, PI],
    ];
    for (let i = 0; i < 4; i++) {
      const c = this.car(i);
      const [x, y, a] = spots[i]!;
      c.setTranslation({ x, y }, true);
      c.setRotation(a, true);
      c.setLinvel({ x: 0, y: 0 }, true);
      c.setAngvel(0, true);
    }
    this.game.pause = KICKOFF_PAUSE;
    this.game.lastTouch = -1;
    this.game.stall = 0;
    this.game.stuck = [0, 0, 0, 0];
    this.game.reverse = [0, 0, 0, 0];
    this.events.push({ kind: "kickoff", tick: this.game.tick });
  }

  /** Advance one fixed tick. */
  step(): void {
    const g = this.game;
    if (g.pause > 0) {
      g.pause -= 1;
    } else {
      for (let i = 0; i < 4; i++) this.drive(i);
    }
    this.world.step();
    g.tick += 1;
    for (let i = 0; i < 4; i++) if (g.cooldowns[i]! > 0) g.cooldowns[i]! -= 1;

    const bp = this.ball().translation();
    if (g.lastTouch === 0 || g.lastTouch === 1) g.stats.possession[g.lastTouch] += 1;
    g.stats.half[bp.x < 0 ? 0 : 1] += 1;

    // Goal: the whole ball past the goal line inside the mouth.
    const line = ARENA.halfLength + ARENA.ballRadius;
    if (Math.abs(bp.y) < ARENA.goalHalfWidth && (bp.x > line || bp.x < -line)) {
      const team: Team = bp.x > 0 ? 0 : 1;
      g.score[team] += 1;
      g.stats.goals[team] += 1;
      const scorer = g.lastTouch === team ? g.lastKicker[team] : team * 2;
      this.events.push({ kind: "goal", tick: g.tick, team, car: scorer, score: [g.score[0], g.score[1]] });
      this.resetKickoff();
    } else if (Math.abs(bp.x) > ARENA.halfLength + ARENA.goalDepth + 2 || Math.abs(bp.y) > ARENA.halfWidth + 2) {
      // Escaped the arena (should not happen with CCD); restart from the centre.
      this.resetKickoff();
    } else if (g.pause === 0) {
      const bv = this.ball().linvel();
      const slow = bv.x * bv.x + bv.y * bv.y < 1.44;
      // 0.1.1 corner referee: cars shoving a ball wedged in a corner keep it jiggling above the slow-ball speed, so in
      // a corner zone the stall counts whatever the speed (it still resets once the ball leaves the zone at speed).
      const cornered = this.rules.cornerReferee && Math.abs(bp.x) > CORNER_X && Math.abs(bp.y) > CORNER_Y;
      g.stall = slow || cornered ? g.stall + 1 : 0;
      if (g.stall >= STALL_TICKS) {
        if (cornered) this.dropBall();
        else this.freeBall(bp);
      }
    }
  }

  /**
   * Corner referee (0.1.1): a ball held in a corner for STALL_TICKS is dropped at the centre spot and every car goes
   * back to its kickoff spot, score unchanged. Squirting the ball out (freeBall) does not work there: the cars
   * crowding the corner sit between the ball and the centre and knock it straight back in.
   */
  private dropBall(): void {
    this.events.push({ kind: "free", tick: this.game.tick });
    this.resetKickoff();
  }

  /** Referee: a ball pinned for 2.5 s squirts out towards the centre spot with a little jitter. */
  private freeBall(bp: { x: number; y: number }): void {
    const ball = this.ball();
    const tx = (this.rng.next() - 0.5) * 6;
    const ty = (this.rng.next() - 0.5) * 6;
    const dx = tx - bp.x;
    const dy = ty - bp.y;
    const d = len(dx, dy) || 1;
    const m = ball.mass();
    const v = ball.linvel();
    ball.applyImpulse({ x: m * ((dx / d) * 9 - v.x), y: m * ((dy / d) * 9 - v.y) }, true);
    this.game.stall = 0;
    this.game.lastTouch = -1;
    this.events.push({ kind: "free", tick: this.game.tick });
  }

  /** Steering, throttle and kicking for one car. */
  private drive(i: number): void {
    const g = this.game;
    const team: Team = i < 2 ? 0 : 1;
    const card = CARDS[g.cards[team]];
    const dir = team === 0 ? 1 : -1; // attacking direction along x
    const body = this.car(i);
    const p = body.translation();
    const a = body.rotation();
    const hx = dcos(a);
    const hy = dsin(a);
    const v = body.linvel();
    const ballBody = this.ball();
    const b = ballBody.translation();
    const bv = ballBody.linvel();

    // Roles: the teammate nearer the ball (ahead-weighted) is the striker.
    const mate = this.car(team === 0 ? 1 - i : 5 - i).translation();
    const myD = len(b.x - p.x, b.y - p.y) + (dir * (p.x - b.x) > 0 ? 3 : 0);
    const mateD = len(b.x - mate.x, b.y - mate.y) + (dir * (mate.x - b.x) > 0 ? 3 : 0);
    const isStriker = card.doublePress || myD < mateD || (myD === mateD && (i & 1) === 0);

    const L = ARENA.halfLength;
    const ownGoalX = -dir * L;
    const oppGoalX = dir * L;
    const laneY = card.lane * ARENA.halfWidth * dir; // the attacking team's left is +y for Red, -y for Blue
    // Ball progress from own goal, 0..1.
    const ballProgress = (dir * b.x + L) / (2 * L);

    let tx: number;
    let ty: number;
    let urgency = 1;
    if (isStriker) {
      {
        // Get behind the ball relative to the aim point, then drive through it.
        const aimY = clamp(laneY * 0.35, -ARENA.goalHalfWidth, ARENA.goalHalfWidth);
        const gx = oppGoalX - b.x;
        const gy = aimY - b.y;
        const gl = len(gx, gy) || 1;
        const behind = 1.25;
        tx = b.x - (gx / gl) * behind + bv.x * 0.12;
        ty = b.y - (gy / gl) * behind + bv.y * 0.12;
        // If we are on the wrong side of the ball, swing wide so we do not knock it home.
        if (dir * (p.x - b.x) > 0.4) {
          ty = b.y + (p.y >= b.y ? 2.2 : -2.2);
          tx = b.x - dir * 1.8;
        }
      }
    } else if (card.waitsForBall && ballProgress < 0.5) {
      // Counter: the second car stays upfield, ready for the break.
      tx = ownGoalX + dir * card.strikerRest * 2 * L;
      ty = clamp(b.y * 0.4 + laneY, -8, 8);
      urgency = 0.8;
    } else {
      // Holder: sit on the line between ball and own goal at the card's depth.
      const holdX = ownGoalX + dir * card.defenderLine * 2 * L;
      const t = clamp((holdX - ownGoalX) / ((b.x - ownGoalX) || 1e-6), 0, 1);
      tx = dir * (b.x - holdX) < 0 ? b.x - dir * 1.5 : holdX;
      ty = clamp(b.y * t, -ARENA.goalHalfWidth - 1.5, ARENA.goalHalfWidth + 1.5);
      if (ballProgress < 0.42) {
        // Keeper mode: guard the mouth, sliding to where the ball will cross.
        const kx = ownGoalX + dir * 2.4;
        let ky = b.y * 0.45;
        if (dir * bv.x < -1) {
          const tHit = (kx - b.x) / bv.x;
          if (tHit > 0 && tHit < 2) ky = b.y + bv.y * tHit;
        }
        tx = kx;
        ty = clamp(ky, -ARENA.goalHalfWidth - 0.4, ARENA.goalHalfWidth + 0.4);
        // Danger: loose ball right in front of goal, go for it.
        if (ballProgress < 0.16 && len(b.x - p.x, b.y - p.y) < 4) {
          tx = b.x - dir * 0.9;
          ty = b.y;
        }
      }
      urgency = 0.85;
    }

    // Steering towards target.
    const dx = tx - p.x;
    const dy = ty - p.y;
    const dist = len(dx, dy);
    const ux = dist > 1e-6 ? dx / dist : hx;
    const uy = dist > 1e-6 ? dy / dist : hy;
    const cross = hx * uy - hy * ux;
    const dot = hx * ux + hy * uy;
    let err = dot >= 0 ? cross : (cross >= 0 ? 1 : -1) * (2 - Math.abs(cross));
    if (cross === 0 && dot < 0) err = 2;
    const mass = body.mass();
    const fwd = hx * v.x + hy * v.y;
    let throttle: number;
    if (g.reverse[i]! > 0) {
      // Backing out of a jam: reverse with the wheel turned.
      g.reverse[i]! -= 1;
      body.setAngvel((i & 1) === 0 ? 4 : -4, true);
      throttle = -0.8;
    } else if (dist < 0.6) {
      // Arrived: face the ball and brake.
      const fx = b.x - p.x;
      const fy = b.y - p.y;
      const fl = len(fx, fy) || 1;
      body.setAngvel(clamp((hx * (fy / fl) - hy * (fx / fl)) * 5, -5, 5), true);
      throttle = clamp(-fwd * 0.3, -0.5, 0.5);
    } else {
      const reverse = dot < -0.35 && dist < 3.5;
      body.setAngvel(clamp((reverse ? -err : err) * 7, -7.5, 7.5), true);
      const speedCap = card.topSpeed * urgency * (dist < 2 ? 0.55 + dist * 0.225 : 1);
      throttle = reverse ? -0.7 : clamp(dot * 1.2, -0.2, 1);
      if (fwd > speedCap) throttle = Math.min(throttle, 0);
      // Pushing hard but not moving: start a reverse-out.
      if (Math.abs(throttle) > 0.4 && fwd * fwd + 0 < 0.36) {
        g.stuck[i]! += 1;
        if (g.stuck[i]! >= STUCK_TICKS) {
          g.stuck[i] = 0;
          g.reverse[i] = REVERSE_TICKS;
        }
      } else g.stuck[i] = 0;
    }
    const jx = hx * throttle * ACCEL * DT * mass;
    const jy = hy * throttle * ACCEL * DT * mass;
    // Tyre grip: bleed off most sideways velocity.
    const latX = v.x - fwd * hx;
    const latY = v.y - fwd * hy;
    body.applyImpulse({ x: jx - latX * mass * 0.22, y: jy - latY * mass * 0.22 }, true);

    // Kick when the ball is just in front of the nose.
    const bx = b.x - p.x;
    const by = b.y - p.y;
    const bd = len(bx, by);
    const reach = ARENA.carHalfLength + ARENA.ballRadius + 0.45;
    if (g.cooldowns[i] === 0 && bd < reach && (hx * bx + hy * by) / (bd || 1) > 0.55) {
      this.kick(i, team, card, b, ballBody);
    }
  }

  private kick(i: number, team: Team, card: CardParams, b: { x: number; y: number }, ballBody: RAPIER.RigidBody): void {
    const g = this.game;
    const dir = team === 0 ? 1 : -1;
    const oppGoalX = dir * ARENA.halfLength;
    const distToGoal = len(oppGoalX - b.x, b.y);
    let ax: number;
    let ay: number;
    let shot = false;
    // Kicking from behind the ball relative to the goal only.
    const facingGoal = dir * (oppGoalX - b.x) > 0;
    if (facingGoal && distToGoal < card.shootRange) {
      shot = true;
      const spread = (1.5 + distToGoal * 0.16) * card.spread;
      const aimY = clamp(card.lane * 1.5 * dir, -2.2, 2.2) + (this.rng.next() - 0.5) * 2 * spread;
      ax = oppGoalX - b.x;
      ay = aimY - b.y;
    } else {
      // Clear or pass up the channel, away from the near wall.
      const side = b.y > 4 ? -1 : b.y < -4 ? 1 : this.rng.next() < 0.5 ? -1 : 1;
      const ty = side * (2 + this.rng.next() * 5);
      ax = clamp(dir * 12 + (Math.abs(b.x) > ARENA.halfLength - 3 ? -Math.sign(b.x) * 6 : 0), -14, 14);
      ay = ty - b.y;
    }
    const al = len(ax, ay) || 1;
    const speed = card.kickSpeed * 0.85 * (0.92 + 0.16 * this.rng.next());
    const v = ballBody.linvel();
    const m = ballBody.mass();
    ballBody.applyImpulse({ x: m * ((ax / al) * speed - v.x), y: m * ((ay / al) * speed - v.y) }, true);
    g.cooldowns[i] = KICK_COOLDOWN;
    g.lastTouch = team;
    g.lastKicker[team] = i;
    g.stats.kicks[team] += 1;
    if (shot) {
      g.stats.shots[team] += 1;
      this.events.push({ kind: "shot", tick: g.tick, team, car: i, distance: Math.round(distToGoal) });
    } else {
      this.events.push({ kind: "clear", tick: g.tick, team, car: i });
    }
  }

  frame(): BotballFrame {
    const f = (body: RAPIER.RigidBody): BodyFrame => {
      const t = body.translation();
      return { x: t.x, y: t.y, a: body.rotation() };
    };
    return {
      tick: this.game.tick,
      ball: f(this.ball()),
      cars: [f(this.car(0)), f(this.car(1)), f(this.car(2)), f(this.car(3))],
      score: [this.game.score[0], this.game.score[1]],
      pause: this.game.pause,
    };
  }

  /** Canonical state hash: every byte that affects future play. */
  stateHash(): Uint8Array {
    const g = this.game;
    g.rng = this.rng.state();
    const w = new ByteWriter(512).ascii("botball/v1").u64(g.tick).u16(g.score[0]).u16(g.score[1]);
    w.u8(cardIndex(g.cards[0])).u8(cardIndex(g.cards[1])).u16(g.pause).u8(g.lastTouch + 1);
    for (const c of g.cooldowns) w.u16(c);
    for (const r of g.rng) w.u32(r);
    w.u8(g.lastKicker[0]).u8(g.lastKicker[1]).u16(g.stall);
    for (let k = 0; k < 4; k++) w.u16(g.stuck[k]!).u16(g.reverse[k]!);
    const s = g.stats;
    for (const arr of [s.goals, s.shots, s.kicks, s.possession, s.half]) w.u32(arr[0]).u32(arr[1]);
    const bodies = [this.ball(), this.car(0), this.car(1), this.car(2), this.car(3)];
    for (const body of bodies) {
      const t = body.translation();
      const lv = body.linvel();
      w.f32(t.x).f32(t.y).f32(body.rotation()).f32(lv.x).f32(lv.y).f32(body.angvel());
    }
    return sha256(w.finish());
  }

  drainEvents(): BotballEvent[] {
    const e = this.events;
    this.events = [];
    return e;
  }

  free(): void {
    this.world.free();
  }
}

export function statsDelta(end: BotballStats, start: BotballStats): BotballStats {
  const d = (a: [number, number], b: [number, number]): [number, number] => [a[0] - b[0], a[1] - b[1]];
  return { goals: d(end.goals, start.goals), shots: d(end.shots, start.shots), kicks: d(end.kicks, start.kicks), possession: d(end.possession, start.possession), half: d(end.half, start.half) };
}

function buildArena(world: RAPIER.World): void {
  const { halfLength: L, halfWidth: W, goalHalfWidth: G, goalDepth: D, wall: T } = ARENA;
  const add = (x: number, y: number, hx: number, hy: number, rot = 0) =>
    world.createCollider(RAPIER.ColliderDesc.cuboid(hx, hy).setTranslation(x, y).setRotation(rot).setRestitution(0.65).setFriction(0.1));
  // Long walls.
  add(0, W + T / 2, L + T, T / 2);
  add(0, -W - T / 2, L + T, T / 2);
  // End walls either side of each goal mouth.
  const seg = (W - G) / 2;
  for (const sx of [-1, 1]) {
    add(sx * (L + T / 2), G + seg, T / 2, seg);
    add(sx * (L + T / 2), -G - seg, T / 2, seg);
    // Goal box: back and sides.
    add(sx * (L + D + T / 2), 0, T / 2, G + T);
    add(sx * (L + D / 2), G + T / 2, D / 2, T / 2);
    add(sx * (L + D / 2), -G - T / 2, D / 2, T / 2);
    // Corner wedges so the ball never parks in a corner.
    for (const sy of [-1, 1]) add(sx * (L - 0.9), sy * (W - 0.9), 1.6, 0.4, sx * sy > 0 ? -PI / 4 : PI / 4);
  }
}

const LIVE_RULES = botballRulesFor(SIM_VERSION)!;

export { CARD_IDS };
