import type { ChangeSet } from "@factory/github";
import { createHash } from "node:crypto";
import { deflateSync } from "node:zlib";

const TYPE_CODE = { commit: 1, tree: 2, blob: 3 } as const;
type ObjectType = keyof typeof TYPE_CODE;

export interface TreeItem {
  name: string;
  mode: string;
  id: string;
}

export const DIRECTORY = "40000";

const hashOf = (type: ObjectType, body: Buffer) => createHash("sha1").update(`${type} ${body.length}\0`).update(body).digest("hex");

/** The objects one push sends, each stored under the id git gives it. */
export class ObjectStore {
  private readonly objects = new Map<string, { type: ObjectType; body: Buffer }>();

  add(type: ObjectType, body: Buffer): string {
    const id = hashOf(type, body);
    this.objects.set(id, { type, body });
    return id;
  }

  /** A version 2 packfile of whole objects, with no deltas. */
  pack(): Buffer {
    const header = Buffer.alloc(12);
    header.write("PACK", 0, "latin1");
    header.writeUInt32BE(2, 4);
    header.writeUInt32BE(this.objects.size, 8);
    const parts: Buffer[] = [header];
    for (const { type, body } of this.objects.values()) parts.push(entryHeader(type, body.length), deflateSync(body));
    const content = Buffer.concat(parts);
    return Buffer.concat([content, createHash("sha1").update(content).digest()]);
  }
}

function entryHeader(type: ObjectType, size: number): Buffer {
  const bytes: number[] = [];
  let rest = Math.floor(size / 16);
  let byte = (TYPE_CODE[type] << 4) | (size % 16);
  while (rest > 0) {
    bytes.push(byte | 0x80);
    byte = rest % 128;
    rest = Math.floor(rest / 128);
  }
  return Buffer.from([...bytes, byte]);
}

/** Git sorts a directory as if its name ended in a slash. */
const sortKey = ({ name, mode }: TreeItem) => Buffer.from(mode === DIRECTORY ? `${name}/` : name);

export function treeBody(items: readonly TreeItem[]): Buffer {
  const sorted = [...items].sort((a, b) => Buffer.compare(sortKey(a), sortKey(b)));
  return Buffer.concat(sorted.flatMap(({ mode, name, id }) => [Buffer.from(`${mode} ${name}\0`), Buffer.from(id, "hex")]));
}

export const treeId = (items: readonly TreeItem[]) => hashOf("tree", treeBody(items));

/** Reads one directory of the base commit; the root is the empty path. */
export type ReadDirectory = (path: string) => Promise<TreeItem[]>;

interface Edits {
  written: Map<string, { mode: string; id: string }>;
  deleted: Set<string>;
  inside: Map<string, Edits>;
}
const noEdits = (): Edits => ({ written: new Map(), deleted: new Set(), inside: new Map() });

function editsOf(changes: ChangeSet, store: ObjectStore): Edits {
  const root = noEdits();
  for (const file of changes.files) {
    const segments = file.path.split("/");
    const name = segments.pop() as string;
    let at = root;
    for (const segment of segments) {
      const next = at.inside.get(segment) ?? noEdits();
      at.inside.set(segment, next);
      at = next;
    }
    if ("deleted" in file) at.deleted.add(name);
    else at.written.set(name, { mode: file.mode, id: store.add("blob", Buffer.from(file.contentBase64, "base64")) });
  }
  return root;
}

/** The base commit's tree with the change set applied, reading only the directories the change touches. */
export async function treeWith(changes: ChangeSet, read: ReadDirectory, store: ObjectStore): Promise<string> {
  const apply = async (edits: Edits, path: string, base: TreeItem[]): Promise<TreeItem[]> => {
    const items = new Map(base.map((item) => [item.name, item]));
    for (const name of edits.deleted) items.delete(name);
    for (const [name, inner] of edits.inside) {
      const existing = items.get(name);
      const child = path ? `${path}/${name}` : name;
      const inside = await apply(inner, child, existing?.mode === DIRECTORY ? await directoryAt(read, child, existing.id) : []);
      if (inside.length === 0) items.delete(name);
      else items.set(name, { name, mode: DIRECTORY, id: store.add("tree", treeBody(inside)) });
    }
    for (const [name, { mode, id }] of edits.written) items.set(name, { name, mode, id });
    return [...items.values()];
  };
  return store.add("tree", treeBody(await apply(editsOf(changes, store), "", await readable(read, ""))));
}

/** GitLab's JSON cannot carry a file name that is not UTF-8. Such a name comes back changed, and a tree built from it would rename the file. */
async function readable(read: ReadDirectory, path: string): Promise<TreeItem[]> {
  const items = await read(path);
  const lossy = items.find((item) => item.name.includes("\ufffd"));
  if (lossy) throw new Error(`GitLab cannot name ${path ? `${path}/` : ""}${lossy.name} exactly, so the factory cannot rebuild its directory`);
  return items;
}

async function directoryAt(read: ReadDirectory, path: string, id: string): Promise<TreeItem[]> {
  const items = await readable(read, path);
  const rebuilt = treeId(items);
  if (rebuilt !== id) throw new Error(`GitLab listed ${path} as tree ${id}, but its entries make ${rebuilt}`);
  return items;
}

export interface NewCommit {
  tree: string;
  parents: readonly string[];
  author: { name: string; email: string };
  at: Date;
  message: string;
}

export function commitBody({ tree, parents, author, at, message }: NewCommit): Buffer {
  const signature = `${author.name} <${author.email}> ${Math.floor(at.getTime() / 1000)} +0000`;
  return Buffer.from([`tree ${tree}`, ...parents.map((parent) => `parent ${parent}`), `author ${signature}`, `committer ${signature}`, "", message].join("\n"));
}
