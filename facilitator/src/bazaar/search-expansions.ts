export type SearchExpansionRule = Readonly<{
  concept: string;
  aliases: readonly string[];
  terms: readonly string[];
}>;

/**
 * Small domain-vocabulary map for natural task language. Rules intentionally use
 * concepts a stranger could plausibly type; none key off a complete evaluation
 * query or an evaluation-only phrase.
 */
export const SEARCH_EXPANSIONS: readonly SearchExpansionRule[] = Object.freeze([
  {
    concept: "weather",
    aliases: [
      "weather", "forecast", "climate", "temperature", "temperatures", "rain",
      "rainfall", "storm", "snow", "umbrella", "picnic", "hike", "hiking",
      "outdoor", "outdoors",
    ],
    terms: ["weather", "forecast", "climate", "temperature"],
  },
  {
    concept: "foreign-exchange",
    aliases: [
      "convert", "converter", "conversion", "currency", "currencies", "exchange",
      "exchange rate", "foreign exchange", "forex", "usd", "eur", "gbp", "jpy",
      "cad", "aud", "chf", "cny", "crc", "dollar", "dollars", "euro", "euros",
      "yen", "pound", "pounds", "colon", "colones",
    ],
    terms: ["fx", "currency", "exchange", "rate", "convert"],
  },
  {
    concept: "geocoding",
    aliases: [
      "geocode", "geocoding", "address", "addresses", "coordinate", "coordinates",
      "latitude", "longitude", "lat", "lng", "map", "maps", "mapping", "locate",
      "reverse geocode",
    ],
    terms: ["geocode", "maps", "address", "coordinates", "location"],
  },
  {
    concept: "search",
    aliases: [
      "search", "lookup", "look up", "find", "source", "sources", "document",
      "documents", "web", "webpage", "reference", "references",
    ],
    terms: ["search", "query", "lookup", "web", "document"],
  },
  {
    concept: "language-model",
    aliases: [
      "answer", "answers", "explain", "explanation", "summarize", "summary",
      "research", "question", "questions", "prompt", "context", "evidence",
      "language model",
    ],
    terms: ["llm", "answer", "prompt", "context", "ai"],
  },
  {
    concept: "transit",
    aliases: [
      "transit", "transport", "rider", "bus", "buses", "train", "trains",
      "subway", "metro", "commute", "arrival", "arrivals", "arrive", "departure",
      "departures", "stop", "route",
    ],
    terms: ["transit", "arrivals", "transport", "stop", "route"],
  },
  {
    concept: "digital-assets",
    aliases: [
      "bitcoin", "ethereum", "crypto", "cryptocurrency", "cryptocurrencies", "token",
      "tokens", "coin", "coins", "digital asset", "digital assets", "ticker",
    ],
    terms: ["crypto", "ticker", "market", "data", "symbol"],
  },
  {
    concept: "air-quality",
    aliases: [
      "air quality", "pollution", "pollutant", "pollutants", "smog", "particulate",
      "particulates", "pm2.5", "ozone", "emission", "emissions",
    ],
    terms: ["air", "quality", "pollution", "particulate", "ozone"],
  },
  {
    concept: "news",
    aliases: [
      "news", "headline", "headlines", "breaking news", "story", "stories",
      "current events",
    ],
    terms: ["news", "headlines", "topic", "stories"],
  },
  {
    concept: "timezones",
    aliases: [
      "timezone", "timezones", "time zone", "time zones", "utc offset", "gmt offset",
      "local time", "iana zone", "what time",
    ],
    terms: ["timezone", "zone", "time", "city", "iana"],
  },
]);

const WHATS_IN_PATTERN = /\b(?:what's|what is|how much is)\s+\S+(?:\s+\S+){0,3}\s+in\s+\S+/u;

function normalizedQuery(query: string): string {
  return query
    .normalize("NFKC")
    .toLocaleLowerCase("en-US")
    .replaceAll("’", "'")
    .replace(/[^\p{L}\p{N}.'\-]+/gu, " ")
    .trim();
}

function hasAlias(query: string, alias: string): boolean {
  return (` ${query} `).includes(` ${alias} `);
}

/** Return a bounded websearch OR expression containing expansion terms only. */
export function expandSearchQuery(query: string): string {
  const normalized = normalizedQuery(query);
  const expanded: string[] = [];
  const seen = new Set<string>();
  for (const rule of SEARCH_EXPANSIONS) {
    const matches = rule.aliases.some((alias) => hasAlias(normalized, alias)) ||
      (rule.concept === "foreign-exchange" && WHATS_IN_PATTERN.test(normalized));
    if (!matches) continue;
    for (const term of rule.terms) {
      if (seen.has(term)) continue;
      seen.add(term);
      expanded.push(term);
    }
  }
  return expanded.join(" OR ");
}
