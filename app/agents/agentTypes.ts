export type AgentAction = {
  action: "generalArtistInfoQuery" | "gigsDatabaseSearch" | "none";
  originalQuery: string;
  agentQuery: string;
};

// todo: add a new agent type that answers queries about music releases and searchs the SQL for it similar to databaseSearchAgent
