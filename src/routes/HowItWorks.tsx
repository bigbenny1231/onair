import type { ReactNode } from "react";
import { Link } from "react-router-dom";
import { Icon } from "@/components/icons";
import { Page, PageHead } from "@/components/layout/Shell";

/** Standalone explainer: how a room runs, how points pay out, what the AI does, and how fairness is checked. */
export default function HowItWorks() {
  return (
    <Page className="pb-16 pt-6 md:pt-10">
      <Link to="/live" className="inline-flex items-center gap-1.5 text-[13px] text-fg-3 underline-offset-4 hover:text-fg-1 hover:underline">
        <Icon name="chevronLeft" size={16} />Back to Live
      </Link>

      <div className="mt-6">
        <PageHead
          kicker="Rooms"
          title="How the rooms work."
          sub="Every room on Onair runs in short rounds. A question goes up, you call YES or NO with points, calls lock, then the next 30 seconds decide it. Rooms run only while someone is watching. When nobody is, the room pauses and nothing is lost."
        />
      </div>

      <Section title="A round, step by step">
        <ol className="space-y-3">
          <Step n={1} title="Open, 20 seconds">The question appears and you can call YES or NO. The bar shows how the pool is split.</Step>
          <Step n={2} title="Lock">Calls close. On house rooms the 30 second window starts 2 to 5 seconds later, when a public random beacon (drand) lands, so nobody can pick the start time.</Step>
          <Step n={3} title="Watch, 30 seconds">What happens on screen decides the answer.</Step>
          <Step n={4} title="Verdict, about 4 seconds">The result is posted and settled on Solana, then the next round opens.</Step>
        </ol>
      </Section>

      <Section title="Points and payouts">
        <ul className="list-disc space-y-2 pl-5 text-[14px] leading-relaxed text-fg-2 marker:text-fg-3">
          <li>Play mode uses free points with no cash value. New wallets can get 1,000 free points, and there is a daily refill of 1,000 points.</li>
          <li>Calls are pooled. Winners split the losing side's pool in proportion to their calls.</li>
          <li>A 2% fee comes out of the losing pool only.</li>
          <li>If nobody called, or nobody called the winning side, the round is void. A round that cannot be decided in time is also void. Every call in a void round is refunded in full.</li>
          <li>Real mode uses SOL. Until Onair opens on mainnet, it runs on test SOL with no value.</li>
        </ul>
      </Section>

      <Section title="The rooms">
        <Room name="Botball">
          Two teams of robot cars play football. Questions look like "Goal in the next 30 s?" or "Red takes 6 or more shots?".
          Each round, each team's coach plays one of six tactic cards: press, overload left, overload right, park the bus, counter, long ball.
          An AI coach picks the card when someone is watching. Otherwise a scripted coach does.
          The match itself is a physics simulation, the same every time from the same start.
        </Room>
        <Room name="Engine Room">
          A live chess game. Questions are about the next 30 seconds of play.
          Chess engines play most games. A daily game can be played by two AI models, move by move, while someone is watching.
          Every AI move is checked for legality. If the AI is slow or out of budget, the engine plays that move instead.
        </Room>
        <Room name="Higher or Lower">
          A host shows a fact, such as a river's length, a city's size or a mountain's height, and asks if the next one is higher or lower.
          The facts come from a fixed pack that was committed before air. The answer is sealed before the question airs.
          No AI decides answers in this room.
        </Room>
      </Section>

      <Section title="What the AI does and does not do">
        <div className="grid gap-3 md:grid-cols-2">
          <Card label="It does">
            <li>Picks Botball tactic cards.</li>
            <li>Plays moves in the Engine Room's AI game.</li>
          </Card>
          <Card label="It does not">
            <li>Decide answers.</li>
            <li>Settle rounds.</li>
            <li>Touch your points.</li>
          </Card>
        </div>
        <p className="mt-4 text-[14px] leading-relaxed text-fg-2">
          The AI only runs while someone is watching, and it has a fixed monthly budget. When the budget runs out, the rooms fall back to scripted play.
        </p>
      </Section>

      <Section title="How fairness is proven">
        <ul className="list-disc space-y-2 pl-5 text-[14px] leading-relaxed text-fg-2 marker:text-fg-3">
          <li>Before a round airs, the answer or the room's secret is sealed and its hash is posted on chain.</li>
          <li>The window's start is fixed by the public drand beacon, not by Onair.</li>
          <li>The room signs a checkpoint of the game every 2 seconds.</li>
          <li>Anyone can replay a round from its record and get the same result. Open Proof on a house round and tap Verify replay: it re-runs the round in your browser.</li>
          <li>Every AI move is recorded as a signed input, so a replay never calls the AI and always matches.</li>
          <li>Because Onair's own server asked the AI for those moves, rounds with AI moves are labelled Operator-trusted moves in the proof.</li>
        </ul>
      </Section>

      <div className="mt-12 surface rounded-[22px] p-5 text-[14px] leading-relaxed text-fg-2">
        Ready to call a round? <Link to="/live" className="font-semibold text-fg-1 underline-offset-4 hover:underline">Go to Live</Link>.
      </div>
    </Page>
  );
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="mt-10">
      <h2 className="text-[20px] font-semibold tracking-[-0.02em] text-fg-1 md:text-[24px]">{title}</h2>
      <div className="mt-4">{children}</div>
    </section>
  );
}

function Step({ n, title, children }: { n: number; title: string; children: ReactNode }) {
  return (
    <li className="surface flex gap-4 rounded-[18px] p-4">
      <span className="num grid h-7 w-7 shrink-0 place-items-center rounded-full bg-white/[.06] text-[13px] font-semibold text-fg-1">{n}</span>
      <div className="min-w-0">
        <div className="text-[15px] font-semibold text-fg-1">{title}</div>
        <p className="mt-1 text-[14px] leading-relaxed text-fg-2">{children}</p>
      </div>
    </li>
  );
}

function Room({ name, children }: { name: string; children: ReactNode }) {
  return (
    <div className="surface mb-3 rounded-[18px] p-4 last:mb-0">
      <h3 className="text-[15px] font-semibold text-fg-1">{name}</h3>
      <p className="mt-1.5 text-[14px] leading-relaxed text-fg-2">{children}</p>
    </div>
  );
}

function Card({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="surface rounded-[18px] p-4">
      <div className="text-[13px] font-semibold uppercase tracking-[0.06em] text-fg-3">{label}</div>
      <ul className="mt-2 list-disc space-y-1.5 pl-5 text-[14px] leading-relaxed text-fg-2 marker:text-fg-3">{children}</ul>
    </div>
  );
}
