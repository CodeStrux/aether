# Specification drift notes

| Date | Spec area | Upstream pin | Our decision | Revisit when |
| --- | --- | --- | --- | --- |
| 2026-08-11 | Bazaar search response | `x402-foundation/x402@c8247c4` | `bazaar.md` names `resources`, while core spec §8.1 uses `items`; emit both keys behind `BAZAAR_SEARCH_ARRAY_KEY=both`. | Upstream reconciles the two response examples. |

| 2026-08-12 | e2e harness | x402@c8247c4 | Stellar-only runs still hard-require `CLIENT_EVM_PRIVATE_KEY` and `CLIENT_SVM_PRIVATE_KEY` (client.ts constructs EVM+SVM signers unconditionally); we supply valid throwaway keys. Candidate upstream issue. | when upstream makes client signers lazy |
| 2026-08-12 | e2e harness | x402@c8247c4 | `pnpm install:all` builds every language's components; Go/uv-less machines fail 15 components irrelevant to a TS-only family. Workaround: `pnpm install` + build `typescript/` workspace + `servers/typescript/http/next` only. Candidate upstream issue. | when setup.sh gains family scoping |
