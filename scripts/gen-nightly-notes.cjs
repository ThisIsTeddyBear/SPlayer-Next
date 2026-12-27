#!/usr/bin/env node
"use strict";

const { execFileSync } = require("node:child_process");
const { writeFileSync } = require("node:fs");
const { resolve } = require("node:path");
const pkg = require("../package.json");

const version = process.env.APP_VERSION || pkg.version;
const repoUrl = process.env.GITHUB_REPOSITORY
  ? `https://github.com/${process.env.GITHUB_REPOSITORY}`
  : pkg.repository.url;
const format = `--pretty=format:- %s ([%h](${repoUrl}/commit/%H))`;
const prevSha = process.env.PREV_COMMIT_SHA;

let commits = "";
try {
  if (prevSha && /^[0-9a-fA-F]+$/.test(prevSha)) {
    const range = `${prevSha}..HEAD`;
    commits = execFileSync("git", ["log", range, format], { encoding: "utf-8" }).trim();
  }
} catch {
  // Silently fallback if prevSha is not locally available or invalid format
}

if (!commits) {
  try {
    commits = execFileSync("git", ["log", "-n", "5", format], { encoding: "utf-8" }).trim();
  } catch {
    commits = "- Routine build update";
  }
}

const content = [`**Version**: \`${version}\``, "", "### Commits", "", commits, ""].join("\n");

const targetFile = resolve(process.cwd(), process.argv[2] || "notes.md");
writeFileSync(targetFile, content, "utf-8");
console.log(`[GenNightlyNotes] Generated release notes to: ${targetFile}`);
