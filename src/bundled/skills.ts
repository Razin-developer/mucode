import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import type { PickerOption } from "../types.ts";

export interface BundledSkillSummary {
  name: string;
  description: string;
  directory: string;
}

const BUNDLED_DIR = dirname(fileURLToPath(import.meta.url));

export const BUNDLED_SKILLS: BundledSkillSummary[] = [
  {
    name: "caveman",
    description: "Ultra-compressed communication mode for terse, accurate answers.",
    directory: join(BUNDLED_DIR, "caveman"),
  },
];

export const BUNDLED_SKILL_DIRS = BUNDLED_SKILLS.map((skill) => skill.directory);

const SKILL_INPUT_PREFIX = "[skill:";

export function skillsOptions(input: string): PickerOption[] {
  const query = skillsCommandQuery(input);
  const skillEntries = BUNDLED_SKILLS.map((skill) => ({
    label: skill.name,
    value: `skills-use:${skill.name}`,
    description: skill.description,
  }));
  const actions: PickerOption[] =
    query.command === "install"
      ? BUNDLED_SKILLS.map((skill) => ({
          label: skill.name,
          value: `skills-install:${skill.name}`,
          description: "Bundled and available by default",
        }))
      : query.command === "list"
        ? skillEntries
        : [
            {
              label: "list skills",
              value: "skills-list",
              description: `${BUNDLED_SKILLS.length} installed skill${BUNDLED_SKILLS.length === 1 ? "" : "s"}`,
            },
            {
              label: "show installed",
              value: "skills-show",
              description: "Print installed skills to the status line",
            },
            ...skillEntries,
          ];

  if (!query.term) return actions;
  return actions.filter((option) =>
    `${option.label} ${option.description} ${option.value}`.toLowerCase().includes(query.term),
  );
}

export function formatInstalledSkills(): string {
  return BUNDLED_SKILLS.map((skill) => `${skill.name}: ${skill.description}`).join("\n");
}

export function resolveSkillsCommand(input: string): "show" | "install-caveman" | null {
  const normalized = input.trim().toLowerCase().replace(/\s+/gu, " ");
  if (normalized === "/skills show" || normalized === "/skills list") return "show";
  if (normalized === "/skills install caveman") return "install-caveman";
  return null;
}

export function skillInputValue(skillName: string, existingInput = ""): string {
  const prompt = existingInput.trim();
  return prompt ? `${SKILL_INPUT_PREFIX}${skillName}] ${prompt}` : `${SKILL_INPUT_PREFIX}${skillName}] `;
}

export function parseSkillInput(input: string): { skillName: string; prompt: string } | null {
  const match = input.trim().match(/^\[skill:([a-z0-9][\w-]*)\]\s*(.*)$/iu);
  if (!match) return null;
  const skillName = match[1];
  if (!skillName) return null;
  const prompt = match[2] ?? "";
  return { skillName, prompt: prompt.trim() };
}

function skillsCommandQuery(input: string): { command: string; term: string } {
  const trimmed = input.trimStart().toLowerCase();
  if (!trimmed.startsWith("/skills")) return { command: "", term: "" };
  const parts = trimmed.slice("/skills".length).trim().split(/\s+/u).filter(Boolean);
  return {
    command: parts[0] ?? "",
    term: parts.join(" "),
  };
}
