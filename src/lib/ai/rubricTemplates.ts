import type { CompetencyKey } from "@/lib/config/taxonomy";
import { mockLadder } from "@/lib/ai/mock/fixtures";
import type { PlanCompetency, RoleFamily } from "@/types/interview";

export type BaseRubricTemplate = {
  roleFamily: RoleFamily;
  defaultCompetencies: CompetencyKey[];
  rubricFocus: string[];
  behavioralThemes: string[];
  ladders: Record<string, PlanCompetency["ladder"]>;
};

const ROLE_COMPETENCIES: Record<RoleFamily, CompetencyKey[]> = {
  software_engineering: ["system_design", "dsa", "backend_apis"],
  data_ml: ["ml_fundamentals", "data_engineering", "statistics"],
  product: ["product_sense", "product_execution", "strategy"],
  design: ["ux_research", "interaction_design", "frontend_web"],
  other: ["domain_other", "product_execution", "strategy"],
};

const templateCache = new Map<RoleFamily, BaseRubricTemplate>();

/**
 * Returns a cached base rubric template (competencies + 5-level base ladders)
 * for a given role family so interview preparation can skip redundant generic
 * template generation and focus LLM tokens on CV-specific probes.
 */
export function getCachedBaseRubricTemplate(
  roleFamily: RoleFamily,
): BaseRubricTemplate {
  const cached = templateCache.get(roleFamily);
  if (cached) return cached;

  const keys = ROLE_COMPETENCIES[roleFamily] ?? ROLE_COMPETENCIES.other;
  const ladders: Record<string, PlanCompetency["ladder"]> = {};
  for (const key of keys) {
    ladders[key] = mockLadder(key);
  }

  const template: BaseRubricTemplate = {
    roleFamily,
    defaultCompetencies: keys,
    rubricFocus: [
      "Clear constraints and problem framing",
      "Concrete tradeoffs with quantitative evidence",
      "Personal ownership and measurable outcomes",
    ],
    behavioralThemes: ["ownership", "conflict_resolution", "ambiguity"],
    ladders,
  };
  templateCache.set(roleFamily, template);
  return template;
}

export function clearRubricTemplateCacheForTest() {
  templateCache.clear();
}

export function rubricTemplateCacheSize() {
  return templateCache.size;
}
