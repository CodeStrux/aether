# Specification drift notes

| Date | Spec area | Upstream pin | Our decision | Revisit when |
| --- | --- | --- | --- | --- |
| 2026-08-11 | Bazaar search response | `x402-foundation/x402@c8247c4` | `bazaar.md` names `resources`, while core spec §8.1 uses `items`; emit both keys behind `BAZAAR_SEARCH_ARRAY_KEY=both`. | Upstream reconciles the two response examples. |
