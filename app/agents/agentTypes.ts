export type AgentAction = {
  action:
    | "generalArtistInfoQuery"
    | "gigsDatabaseSearch"
    | "musicReleasesDatabaseSearch"
    | "none";
  originalQuery: string;
  agentQuery: string;
};
