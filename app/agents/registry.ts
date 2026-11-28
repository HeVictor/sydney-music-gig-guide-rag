import { gigsDatabaseSearchAgent } from "./gigsDatabaseSearchAgent";
import { generalArtistInfoRagAgent } from "./generalArtistInfoRagAgent";
import { AgentType, AgentRequest, AgentResponse } from "./types";
import { unknownAgent } from "./unknownAgent";
import { musicReleasesDatabaseSearchAgent } from "./musicReleasesDatabaseSearchAgent";

type AgentExecutor = (request: AgentRequest) => Promise<AgentResponse>;

export const agentRegistry: Record<AgentType, AgentExecutor> = {
  gigsDatabaseSearch: gigsDatabaseSearchAgent,
  musicReleasesDatabaseSearch: musicReleasesDatabaseSearchAgent,
  generalArtistInfoRag: generalArtistInfoRagAgent,
  unknown: unknownAgent,
};

export function getAgent(agentType: AgentType): AgentExecutor {
  const agent = agentRegistry[agentType];
  if (!agent) {
    throw new Error(`Unknown agent type: ${agentType}`);
  }
  return agent;
}
