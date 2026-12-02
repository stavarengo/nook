// Fails unless the pushed tag is v<version> for the version in package.json, the tag still points at the commit this run builds, no release has the version yet, and the version is newer than the latest published release.
// Reads TAG, EXPECTED_SHA, GH_TOKEN, GITHUB_API_URL and GITHUB_REPOSITORY, as the release workflow sets them, and writes the version to GITHUB_OUTPUT.
import { appendFileSync, readFileSync } from "node:fs";

function fail(message) {
    console.error(`::error::${message}`);
    process.exit(1);
}

const { TAG: tag = "", EXPECTED_SHA: expectedSha, GH_TOKEN: token, GITHUB_API_URL: api, GITHUB_REPOSITORY: repository } = process.env;
const { version } = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8"));
const numbers = (text) => /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.exec(text)?.slice(1).map(BigInt);

const current = numbers(version);
if (!current) fail(`package.json has the version ${version}. A release needs a plain major.minor.patch version without leading zeros.`);
if (tag !== `v${version}`) fail(`The tag ${tag} does not match the version ${version} in package.json. Push the tag v${version}, or change the version first.`);

/** The JSON GitHub answers for a path of this repository, or null when it answers 404. */
async function github(path) {
    const response = await fetch(`${api}/repos/${repository}/${path}`, { headers: { accept: "application/vnd.github+json", authorization: `Bearer ${token}` } });
    if (response.status === 404) return null;
    if (!response.ok) fail(`GitHub answered ${response.status} to ${path}.`);
    return response.json();
}

let target = (await github(`git/ref/tags/${tag}`))?.object;
while (target?.type === "tag") target = (await github(`git/tags/${target.sha}`))?.object;
if (target?.sha !== expectedSha) fail(`The tag ${tag} points at ${target?.sha ?? "nothing"} now, not at ${expectedSha}, which this run built. This run stops without publishing anything more.`);

if (await github(`releases/tags/${tag}`)) fail(`The release ${tag} is already published, and a published version is never rebuilt. Raise the version and push a new tag.`);
const latest = await github("releases/latest");
if (latest) {
    const newest = numbers(latest.tag_name.replace(/^v/, ""));
    if (!newest) fail(`The latest published release is ${latest.tag_name}, which is not a major.minor.patch version, so this run cannot tell whether ${tag} is newer.`);
    const differs = current.findIndex((part, index) => part !== newest[index]);
    if (differs < 0 || current[differs] < newest[differs]) fail(`The latest published release is ${latest.tag_name}, and ${tag} is not newer. Nook releases only versions newer than the latest one.`);
}

if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `version=${version}\n`);
console.log(`The tag ${tag} points at ${expectedSha}, and ${version} is newer than the latest published release.`);
