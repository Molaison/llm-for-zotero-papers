import { execFileSync } from "node:child_process";

const upstream = "https://github.com/yilewang/llm-for-zotero.git";
const git = (...args) =>
  execFileSync("git", args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "inherit"],
  }).trim();
const changedPaths = (from, to) =>
  git("diff", "--no-renames", "--name-only", from, to)
    .split("\n")
    .filter(Boolean);

function checkUpstream() {
  const options = process.argv.slice(2);
  if (options.some((option) => option !== "--offline"))
    throw new Error("Usage: npm run check:upstream -- [--offline]");
  if (git("rev-parse", "--is-shallow-repository") === "true") {
    throw new Error(
      "This check needs full Git history. Run git fetch --unshallow first.",
    );
  }

  // Use a private ref so the check never rewrites a developer's remotes,
  // FETCH_HEAD, working tree or index. Refuse a rewritten upstream history.
  const ref = "refs/papers/upstream-main";
  if (!options.includes("--offline")) {
    git(
      "fetch",
      "--no-tags",
      "--no-write-fetch-head",
      upstream,
      "refs/heads/main:" + ref,
    );
  }
  const tip = git("for-each-ref", "--format=%(objectname)", ref);
  if (!tip)
    throw new Error(
      "No upstream cache yet. Run npm run check:upstream once with network access.",
    );
  const base = git("merge-base", "HEAD", tip);
  const range = "HEAD.." + tip;
  const count = git("rev-list", "--count", range);
  console.log(
    `Upstream main ${tip} · ${count} unmerged commit(s) since ${base.slice(0, 8)}`,
  );
  if (base === tip) return;
  const forkFiles = new Set(changedPaths(base, "HEAD"));
  const overlap = changedPaths(base, tip).filter((path) => forkFiles.has(path));
  console.log(git("log", "--oneline", "--reverse", range));
  console.log(`Changed on both sides (${overlap.length} files to review)`);
  for (const path of overlap) console.log("  " + path);
}

try {
  checkUpstream();
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
