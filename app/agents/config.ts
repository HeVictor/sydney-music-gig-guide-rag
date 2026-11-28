import { AgentType, AgentConfig } from "./types";

export const agentConfigs: Record<AgentType, AgentConfig> = {
  gigsDatabaseSearch: {
    name: "Gigs Database Search Agent",
    description:
      "For extracting search parameters from user queries to look up data for gigs in Sydney, and returning the results",
  },
  musicReleasesDatabaseSearch: {
    name: "Music Releases Database Search Agent",
    description:
      "For extracting search parameters from user queries to look up music releases (albums, EPs and singles) by artists",
  },
  generalArtistInfoRag: {
    name: "General Artist Info Agent",
    description:
      "For handling user queries asking questions about general facts and information regarding music artists",
  },
  unknown: {
    name: "Unknown Agent fallback",
    description:
      "For explaining to users when their queries cannot be answered by one of the other existing agents, and will do its best to still try and answer the user's query",
  },
};
