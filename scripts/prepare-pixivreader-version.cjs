const fs = require("node:fs")
const { execFileSync } = require("node:child_process")

const git = (...args) => execFileSync("git", args, { encoding: "utf8" }).trim()
const manifestPath = "Pix-Scripting/script.json"
const configPath = "Pix-Scripting/src/config.ts"
const base = git("merge-base", "HEAD", "refs/remotes/upstream/main")
const upstream = JSON.parse(git("show", `${base}:${manifestPath}`)).version
if (!/^\d+\.\d+\.\d+$/.test(upstream)) {
  throw new Error(`Invalid version at upstream commit ${base}: ${upstream}`)
}

const tagPrefix = `v${upstream}.`
const tagSuffix = "-pixivreader"
const tags = git("tag", "--list", `${tagPrefix}*${tagSuffix}`).split("\n")
let last = 0n
for (const tag of tags) {
  const counter = tag.slice(tagPrefix.length, -tagSuffix.length)
  if (/^\d+$/.test(counter) && BigInt(counter) > last) last = BigInt(counter)
}
const manifest = fs.readFileSync(manifestPath, "utf8")
const previous = JSON.parse(manifest).version
if (!/^\d+\.\d+\.\d+\.\d+$/.test(previous)) {
  throw new Error(`Invalid fork version: ${previous}`)
}
const previousParts = previous.split(".").map(BigInt)
const upstreamParts = upstream.split(".").map(BigInt)
const firstChange = upstreamParts.findIndex((part, index) => part !== previousParts[index])
if (firstChange >= 0 && upstreamParts[firstChange] < previousParts[firstChange]) {
  throw new Error(`Merged upstream version ${upstream} is older than package ${previous}`)
}
if (firstChange === -1 && previousParts[3] > last) last = previousParts[3]

const version = `${upstream}.${last + 1n}`
const config = fs.readFileSync(configPath, "utf8")
const fallback = `Script.metadata?.version ?? "${previous}"`
const oldVersionField = `"version": "${previous}"`
if (!config.includes(fallback) || !manifest.includes(oldVersionField)) {
  throw new Error("Cannot update the script manifest and fallback version in sync")
}
const readme = fs.readFileSync("README.md", "utf8")
const newReadme = readme
  .replace("| `v" + previous + "` |", "| `v" + version + "` |")
  .replace(`[v${previous} 发布页]`, `[v${version} 发布页]`)
  .replace(`/tag/v${previous}-pixivreader)`, `/tag/v${version}-pixivreader)`)
if (!newReadme.includes("| `v" + version + "` |") ||
    !newReadme.includes(`/tag/v${version}-pixivreader)`)) {
  throw new Error("Cannot update the README installation links")
}

fs.writeFileSync(manifestPath, manifest.replace(oldVersionField, `"version": "${version}"`))
fs.writeFileSync(configPath, config.replace(fallback, `Script.metadata?.version ?? "${version}"`))
fs.writeFileSync("README.md", newReadme)
process.stdout.write(version)
