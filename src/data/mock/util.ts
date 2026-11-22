export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
export const latency = () => sleep(280 + Math.random() * 380);
const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
export const sig = (n = 88) => Array.from({ length: n }, () => B58[Math.floor(Math.random() * 58)]).join("");
export const uid = () => Math.random().toString(36).slice(2, 10);
export class Emitter<T> {
  private s = new Set<(v: T) => void>();
  on(cb: (v: T) => void) { this.s.add(cb); return () => { this.s.delete(cb); }; }
  emit(v: T) { this.s.forEach((cb) => cb(v)); }
  get size() { return this.s.size; }
}
