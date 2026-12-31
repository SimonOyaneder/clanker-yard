import { createHash } from "node:crypto";
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { RequestError } from "@octokit/request-error";
import { RUN_DIR } from "../git/tree";
import type { GitHubClient } from "./client";

const branch = "yard-previews";
const prefix = "docs: PR screenshots [skip ci] ";
const png = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex");

export function requiredScreenshots(rule: { added?: string; changed?: string }, changed: string[], base: Set<string>) {
  const all = rule.changed && new RegExp(rule.changed);
  const added = rule.added && new RegExp(rule.added);
  return changed.filter(path => (all && all.test(path)) || (added && added.test(path) && !base.has(path)));
}

/** Solo PNG explícitos del directorio reservado. Nunca seguir symlinks a otros archivos del host. */
export function readScreenshots(cwd: string) {
  const dir = join(cwd, RUN_DIR, "demo");
  for (const path of [join(cwd, RUN_DIR), dir]) {
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (!stat) return [];
    if (!stat.isDirectory()) throw new Error(`${path} debe ser una carpeta sin symlinks.`);
  }
  let total = 0;
  return readdirSync(dir).filter(name => name.endsWith(".png")).sort().map(name => {
    const file = join(dir, name);
    const stat = lstatSync(file);
    total += stat.size;
    if (!/^[a-z0-9][a-z0-9-]{0,79}\.png$/.test(name) || !stat.isFile() || stat.nlink !== 1 || total > 12 * 1024 * 1024) {
      throw new Error(`Demo inválida: ${name}. Usa archivos nombre-corto.png sin enlaces, hasta 12 MiB en total.`);
    }
    const bytes = readFileSync(file);
    if (!bytes.subarray(0, png.length).equals(png) || !bytes.subarray(-8).equals(Buffer.from("49454e44ae426082", "hex"))) {
      throw new Error(`${name} no es un PNG completo.`);
    }
    return { name, bytes };
  });
}

/** Un commit por demo, en una rama huérfana privada. Los enlaces fijan el SHA; nunca se fuerza el avance. */
export async function publishScreenshots(client: GitHubClient, owner: string, repo: string, cwd: string) {
  const images = readScreenshots(cwd);
  if (!images.length) return "";
  const target = { owner, repo };
  const { data: metadata } = await client.request("GET /repos/{owner}/{repo}", target);
  if (!metadata.private || metadata.default_branch === branch) throw new Error("Las demos requieren una rama separada en un repo privado.");
  const digest = createHash("sha256");
  for (const { name, bytes } of images) digest.update(name).update(bytes);
  const message = prefix + digest.digest("hex");
  const markdown = (sha: string) => "\n\n## Demo\n\n" + images.map(({ name }) => {
    const label = name.slice(0, -4).replace(/^\d+-/, "").replaceAll("-", " ");
    const url = `https://github.com/${owner}/${repo}/blob/${sha}/${name}`;
    return `[![${label}](${url}?raw=true)](${url})`;
  }).join("\n\n");

  let parent: string | undefined;
  try {
    parent = (await client.request("GET /repos/{owner}/{repo}/git/ref/{ref}", { ...target, ref: `heads/${branch}` })).data.object.sha;
  } catch (error) {
    if (!(error instanceof RequestError && error.status === 404)) throw error;
  }
  if (parent) {
    const { data } = await client.request("GET /repos/{owner}/{repo}/git/commits/{commit_sha}", { ...target, commit_sha: parent });
    if (data.message === message) return markdown(parent);
    if (!data.message.startsWith(prefix)) throw new Error(`La rama ${branch} ya está ocupada.`);
  }
  const tree = [];
  for (const { name, bytes } of images) {
    const { data } = await client.request("POST /repos/{owner}/{repo}/git/blobs", { ...target, encoding: "base64", content: bytes.toString("base64") });
    tree.push({ path: name, mode: "100644" as const, type: "blob" as const, sha: data.sha });
    await pause(1000);
  }
  const { data: files } = await client.request("POST /repos/{owner}/{repo}/git/trees", { ...target, tree });
  await pause(1000);
  const { data: commit } = await client.request("POST /repos/{owner}/{repo}/git/commits", {
    ...target, message, tree: files.sha, parents: parent ? [parent] : [],
  });
  await pause(1000);
  if (parent) {
    await client.request("PATCH /repos/{owner}/{repo}/git/refs/{ref}", { ...target, ref: `heads/${branch}`, sha: commit.sha, force: false });
  } else {
    await client.request("POST /repos/{owner}/{repo}/git/refs", { ...target, ref: `refs/heads/${branch}`, sha: commit.sha });
  }
  return markdown(commit.sha);
}
