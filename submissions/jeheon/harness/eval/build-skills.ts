// Writes harness/skills/<product>.md from the clinical tables (src/agent/skills.ts). $0.
import { writeFileSync } from "node:fs";
import { offered, renderSkill, SKILLS_DIR } from "../src/agent/skills.ts";

for (const p of offered()) writeFileSync(new URL(`${p.id}.md`, SKILLS_DIR), renderSkill(p.id));
console.log(`wrote ${offered().length} skills to ${SKILLS_DIR.pathname}`);
