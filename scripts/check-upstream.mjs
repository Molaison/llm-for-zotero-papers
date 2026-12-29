// Selective sync deliberately has no merge commit. Compare against the last
// inspected upstream tip, not a merge base that includes already ported fixes.
import { execFileSync } from "node:child_process";

const upstream = "https://github.com/yilewang/llm-for-zotero.git";
const checkpoint = "6a124469495c67b44759cdc14da7572588e2d59c";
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
  if (git("merge-base", checkpoint, tip) !== checkpoint)
    throw new Error(
      "The upstream checkpoint is no longer an ancestor. Review upstream history before syncing.",
    );

  const range = checkpoint + ".." + tip;
  const count = git("rev-list", "--count", range);
  console.log(
    `Upstream main ${tip} · ${count} new commit(s) since selective review at ${checkpoint.slice(0, 8)}`,
  );
  if (tip === checkpoint) {
    console.log(
      "Only new changes are counted. See docs/upstream-sync-20261227.md for the reviewed ports.",
    );
    return;
  }
  const base = git("merge-base", "HEAD", tip);
  const forkFiles = new Set(changedPaths(base, "HEAD"));
  const overlap = changedPaths(checkpoint, tip).filter((path) =>
    forkFiles.has(path),
  );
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
