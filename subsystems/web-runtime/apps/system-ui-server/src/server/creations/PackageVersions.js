// Which of two package versions is newer.

/** "1.10.0" > "1.9.2"; "1.0.0-beta" < "1.0.0" < "1.0.0-1"; what follows a "+" names a build and is not compared. */
export function compareVersions(a, b) {
  const parts = (value) => String(value).split("+")[0].split(/[.-]/u);
  const [pa, pb] = [parts(a), parts(b)];
  // A missing part counts as 0; a word (alpha, beta, rc) stands before any number.
  for (let i = 0; i < Math.max(pa.length, pb.length); i += 1) {
    const [x, y] = [pa[i] ?? "0", pb[i] ?? "0"];
    const [nx, ny] = [/^\d+$/u.test(x), /^\d+$/u.test(y)];
    const diff = nx && ny ? Number(x) - Number(y) : nx !== ny ? (nx ? 1 : -1) : x < y ? -1 : x > y ? 1 : 0;
    if (diff) return Math.sign(diff);
  }
  return 0;
}
