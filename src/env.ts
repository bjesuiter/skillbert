import type { Inbox } from "./inbox";
import type { SkillbertPi } from "./pi";

export interface SkillbertEnv {
  INBOX: DurableObjectNamespace<Inbox>;
  PI: DurableObjectNamespace<SkillbertPi>;
  SKILLS_REPOSITORY?: string;
  SKILLBERT_MCP_TOKEN?: string;
  GITHUB_TOKEN?: string;
  PI_MODEL?: string;
  RADIUS_API_KEY?: string;
  DAYTONA_API_KEY?: string;
  DAYTONA_SNAPSHOT?: string;
}
