-- Frozen Bazaar retrieval corpus. It is intentionally data-only and deterministic.
-- 120 realistic HTTP APIs + 12 MCP tools + 20 hand-curated distractors = 152 listings.
-- Resource key: network|resource_url|tool_name (or empty)|pay_to

with http_catalog as (
  select n, (array['weather', 'fx', 'geocode', 'search', 'llm', 'market-data', 'transit', 'air-quality', 'news', 'timezone'])[((n - 1) % 10) + 1] as domain
  from generate_series(1, 120) as n
)
insert into resources (id, network, resource_url, tool_name, pay_to, type, info, input_schema, route_template, service_name, description, tags, icon_url, mime_type, param_text, accepts, last_settle_tx, first_seen_at, last_seen_at)
select ('00000000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid,
  'stellar:testnet', 'https://api' || lpad(n::text, 3, '0') || '.example/' || domain, null, 'GHTTP' || lpad(n::text, 51, '0'), 'http',
  jsonb_build_object('input', jsonb_build_object('type', 'http', 'method', 'GET', 'queryParams', jsonb_build_object('q', domain))),
  '{"$schema":"https://json-schema.org/draft/2020-12/schema","type":"object"}'::jsonb, null,
  initcap(replace(domain, '-', ' ')) || ' Atlas ' || n, 'Reliable ' || domain || ' API with structured current and historical responses.',
  array[domain, 'api', 'structured'], 'https://icons.example/' || domain || '.svg', 'application/json',
  'q query city location symbol date language units',
  jsonb_build_array(jsonb_build_object(
    'scheme', 'exact',
    'network', 'stellar:testnet',
    'amount', '1000',
    'asset', 'CPLAY',
    'payTo', 'GHTTP' || lpad(n::text, 51, '0'),
    'maxTimeoutSeconds', 60,
    'extra', '{}'::jsonb
  )),
  'eval-http-' || lpad(n::text, 4, '0'), '2025-01-01T00:00:00Z'::timestamptz + (n || ' hours')::interval, '2026-01-01T00:00:00Z'::timestamptz + (n || ' hours')::interval
from http_catalog;

with mcp_catalog as (
  select n, (array['weather', 'fx', 'geocode', 'search', 'llm', 'data'])[((n - 1) % 6) + 1] as domain
  from generate_series(1, 12) as n
)
insert into resources (id, network, resource_url, tool_name, pay_to, type, info, input_schema, route_template, service_name, description, tags, icon_url, mime_type, param_text, accepts, last_settle_tx, first_seen_at, last_seen_at)
select ('00000000-0000-4001-8000-' || lpad(n::text, 12, '0'))::uuid,
  'stellar:testnet', 'https://mcp' || lpad(n::text, 2, '0') || '.example/tools', 'mcp_' || replace(domain, '-', '_') || '_' || n, 'GMCP' || lpad(n::text, 52, '0'), 'mcp',
  jsonb_build_object('input', jsonb_build_object('type', 'mcp', 'toolName', 'mcp_' || replace(domain, '-', '_') || '_' || n, 'transport', 'streamable-http', 'inputSchema', jsonb_build_object('type', 'object'))),
  '{"$schema":"https://json-schema.org/draft/2020-12/schema","type":"object"}'::jsonb, null,
  'MCP ' || initcap(replace(domain, '-', ' ')) || ' Tools', 'MCP tool for ' || domain || ' lookups and agent workflows.',
  array['mcp', domain, 'tool'], 'https://icons.example/mcp-' || domain || '.svg', 'application/json', 'city asset symbol query coordinates',
  jsonb_build_array(jsonb_build_object(
    'scheme', 'exact',
    'network', 'stellar:testnet',
    'amount', '1000',
    'asset', 'CPLAY',
    'payTo', 'GMCP' || lpad(n::text, 52, '0'),
    'maxTimeoutSeconds', 60,
    'extra', '{}'::jsonb
  )),
  'eval-mcp-' || lpad(n::text, 4, '0'), '2025-06-01T00:00:00Z'::timestamptz + (n || ' hours')::interval, '2026-02-01T00:00:00Z'::timestamptz + (n || ' hours')::interval
from mcp_catalog;

with distractors (resource_url, pay_to, service_name, description, tags, param_text, last_seen_at) as (
  values
    ('https://weather-wize.example/current', 'GWEATHERWIZE00000000000000000000000000000000000000000000', 'Weather Wize', 'Near-name weather listing with sparse coverage.', array['weather'], 'city', '2026-02-01T00:00:00Z'::timestamptz),
    ('https://weatherwise.example/forecast', 'GWEATHERWISE0000000000000000000000000000000000000000000', 'WeatherWise Forecast', 'Detailed forecasts and severe-weather alerts.', array['weather','forecast'], 'city units date', '2026-02-04T00:00:00Z'::timestamptz),
    ('https://tag-stuffed.example/search', 'GTAGSTUFFED000000000000000000000000000000000000000000', 'Universal Answers', 'tag-stuffed listing intended as a ranking distractor.', array['weather','fx','geocode','search','llm'], 'anything everything', '2026-02-03T00:00:00Z'::timestamptz),
    ('https://archive.example/weather', 'GSTALEWEATHER000000000000000000000000000000000000000000', 'Ancient Weather Archive', 'Historical weather records with no current conditions.', array['weather','archive'], 'year station', '2019-01-01T00:00:00Z'::timestamptz),
    ('https://shared.example/quote', 'GSHAREDONE', 'Shared Quote One', 'First payee for the same URL quotation endpoint.', array['fx','quote'], 'from to amount', '2026-02-01T00:00:00Z'::timestamptz),
    ('https://shared.example/quote', 'GSHAREDTWO', 'Shared Quote Two', 'Second payee for the same URL quotation endpoint.', array['fx','quote'], 'from to amount', '2026-02-02T00:00:00Z'::timestamptz),
    ('https://shared.example/weather-alert', 'GSHAREDTHREE', 'Shared Alert One', 'First payee for the same URL weather-alert endpoint.', array['weather','alerts'], 'city severity', '2026-02-01T00:00:00Z'::timestamptz),
    ('https://shared.example/weather-alert', 'GSHAREDFOUR', 'Shared Alert Two', 'Second payee for the same URL weather-alert endpoint.', array['weather','alerts'], 'city severity', '2026-02-02T00:00:00Z'::timestamptz),
    ('https://geocoder-lite.example/lookup', 'GGEO00000000000000000000000000000000000000000000000000001', 'Geo Coder Lite', 'Simple address to coordinate conversion.', array['geocode'], 'address country', '2026-02-01T00:00:00Z'::timestamptz),
    ('https://geocoder-pro.example/lookup', 'GGEO00000000000000000000000000000000000000000000000000002', 'Geocode Pro', 'Batch geocoding and reverse coordinate lookup.', array['geocode','maps'], 'address latitude longitude', '2026-02-03T00:00:00Z'::timestamptz),
    ('https://convert.example/currency', 'GFX000000000000000000000000000000000000000000000000000001', 'Currency Convert', 'Live foreign exchange conversion.', array['fx','currency'], 'from to amount', '2026-02-02T00:00:00Z'::timestamptz),
    ('https://currncy.example/rates', 'GFX000000000000000000000000000000000000000000000000000002', 'Currncy Rates', 'Intentionally misspelled near-name FX listing.', array['fx'], 'base quote', '2026-02-02T00:00:00Z'::timestamptz),
    ('https://search-beacon.example/web', 'GSEARCH00000000000000000000000000000000000000000000000001', 'Search Beacon', 'Web and document search API.', array['search','web'], 'query language', '2026-02-01T00:00:00Z'::timestamptz),
    ('https://answer.example/llm', 'GLLM000000000000000000000000000000000000000000000000000001', 'LLM Answerer', 'Grounded language-model answers.', array['llm','ai'], 'prompt context', '2026-02-01T00:00:00Z'::timestamptz),
    ('https://transit.example/arrivals', 'GTRANSIT0000000000000000000000000000000000000000000000001', 'Transit Pulse', 'Live public transport arrivals.', array['transit'], 'stop route', '2026-02-01T00:00:00Z'::timestamptz),
    ('https://crypto.example/ticker', 'GCRYPTO00000000000000000000000000000000000000000000000001', 'Crypto Stream', 'Digital asset price ticker.', array['market-data','crypto'], 'symbol currency', '2026-02-01T00:00:00Z'::timestamptz),
    ('https://air.example/quality', 'GAIR000000000000000000000000000000000000000000000000000001', 'Air Quality Lens', 'Current particulate and ozone readings.', array['air-quality'], 'latitude longitude city', '2026-02-01T00:00:00Z'::timestamptz),
    ('https://news.example/headlines', 'GNEWS00000000000000000000000000000000000000000000000000001', 'News Signal', 'Latest topic headlines.', array['news'], 'topic language', '2026-02-01T00:00:00Z'::timestamptz),
    ('https://maps.example/match', 'GMAPS00000000000000000000000000000000000000000000000000001', 'Map Matcher', 'Road-snapping and route matching.', array['maps','geocode'], 'latitude longitude trace', '2026-02-01T00:00:00Z'::timestamptz),
    ('https://time.example/zone', 'GTIME00000000000000000000000000000000000000000000000000001', 'Timezone Oracle', 'IANA timezone lookup from a place.', array['timezone','geocode'], 'city latitude longitude', '2026-02-01T00:00:00Z'::timestamptz)
)
insert into resources (id, network, resource_url, tool_name, pay_to, type, info, input_schema, route_template, service_name, description, tags, icon_url, mime_type, param_text, accepts, last_settle_tx, first_seen_at, last_seen_at)
select md5(resource_url || '|' || pay_to)::uuid,
  'stellar:testnet', resource_url, null, pay_to, 'http', jsonb_build_object('input', jsonb_build_object('type', 'http', 'method', 'GET')),
  '{"$schema":"https://json-schema.org/draft/2020-12/schema","type":"object"}'::jsonb, null, service_name, description, tags, 'https://icons.example/eval.svg', 'application/json',
  param_text, jsonb_build_array(jsonb_build_object(
    'scheme', 'exact',
    'network', 'stellar:testnet',
    'amount', '1000',
    'asset', 'CPLAY',
    'payTo', pay_to,
    'maxTimeoutSeconds', 60,
    'extra', '{}'::jsonb
  )),
  'eval-distractor-' || row_number() over (), '2025-01-01T00:00:00Z'::timestamptz, last_seen_at
from distractors;
