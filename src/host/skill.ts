/**
 * Bundled `doc-review` skill: one SKILL.md read from the package at list/get time, served through
 * `ctx.skills.registerProvider` (verified shape in docs/STEP0-HOST-CONTRACT.md §3.2).
 */
import { dirname } from "node:path";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import type { SkillCandidate, SkillDefinition, SkillProvider, SkillRegistry } from "@deepseek-ai/dsh-skill";

export const SKILL_NAME = "doc-review";

/** Upstream constant `BUNDLED_SKILL_RANK` (packages/skill/skill/src/index.ts:31), inlined to avoid a runtime peer import. */
const BUNDLED_SKILL_RANK = 600 as const;

export interface SkillContext {
  skills: SkillRegistry;
}

/** Parse SKILL.md frontmatter: YAML `name` + `description` are mandatory (upstream rule). */
export function parseSkill(raw: string, path = "SKILL.md"): { description: string; content: string } {
  const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/u.exec(raw);
  if (frontmatter?.[1] === undefined) throw new Error(`doc-review: ${path} has no YAML frontmatter`);
  const field = (key: string): string | undefined => {
    const match = new RegExp(`^${key}:\\s*(.+)$`, "mu").exec(frontmatter[1]!);
    return match?.[1]?.trim().replace(/^["']|["']$/g, "");
  };
  const name = field("name");
  const description = field("description");
  if (name !== SKILL_NAME) throw new Error(`doc-review: ${path} frontmatter name must be "${SKILL_NAME}"`);
  if (!description) throw new Error(`doc-review: ${path} has no description`);
  return { description, content: raw.slice(frontmatter[0].length).trim() };
}

/** Register the bundled skill provider synchronously inside `apply()`. */
export function registerSkill(ctx: SkillContext, skillFile: string): () => void {
  const directory = fileURLToPath(new URL(".", `file://${skillFile}`));
  const provider: SkillProvider = {
    name: "dsh-doc-studio",
    async list(): Promise<readonly SkillCandidate[]> {
      const { description } = parseSkill(await readFile(skillFile, "utf8"), skillFile);
      return [{
        name: SKILL_NAME,
        description,
        invocation: { modelInvocable: true, userInvocable: true },
        provider: "dsh-doc-studio",
        source: "bundled",
        rank: BUNDLED_SKILL_RANK,
        resourceBase: { kind: "directory", path: directory },
        locator: skillFile,
      }];
    },
    async get(_candidate: SkillCandidate): Promise<SkillDefinition | undefined> {
      const { description, content } = parseSkill(await readFile(skillFile, "utf8"), skillFile);
      return {
        name: SKILL_NAME,
        description,
        invocation: { modelInvocable: true, userInvocable: true },
        provider: "dsh-doc-studio",
        source: "bundled",
        resourceBase: { kind: "directory", path: directory },
        content,
      };
    },
  };
  return ctx.skills.registerProvider(() => provider);
}
