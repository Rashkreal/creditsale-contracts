# CreditSale

Trustless peer-to-peer deferred-payment ("nasiya") marketplace for the DUR token on Arbitrum One. Sellers deliver DUR now; buyers pay in USDC later, backed either by WBTC/WETH collateral or by an on-chain pairwise trust score (Business Level).

## Deployed contracts (Arbitrum One)

| Contract | Address |
|----------|---------|
| CreditSale (verified) | `0x61a011ca9a21Ec4073fA7E20448cbec86958B182` |
| DUR token (OpenZeppelin ERC-20, unmodified) | `0x92E1EbD0Cfac092047AB4a69B6E6a8ECA0687e26` |

App & whitepaper: https://nasiyasale.vercel.app — used alongside the separate [ListingMarket](https://github.com/Rashkreal/ListingMarket) contract (WBTC credit market): two independent contracts, one shared UI.

## Design highlights

- **Ownerless / trustless** — no admin, no upgrade path, no pause. Rules cannot change after deployment.
- **Oracle safety** — Chainlink price feeds gated by the Arbitrum L2 sequencer uptime feed; snapshot prices at listing time plus a mandatory two-sided deviation check at approval; layered fresh/stale/snapshot fallbacks so a dead feed can never permanently strand collateral.
- **Rahn principle** — on default the seller receives exactly the debt-equivalent of collateral; any surplus returns to the buyer.
- **Pairwise Business Level** — uncollateralized credit is limited to 10x the trust earned with that specific counterparty; trust is not transferable between counterparties.

## Build & test

```bash
npm install
npx hardhat compile   # solc 0.8.34, optimizer 200 runs, viaIR
npx hardhat test      # 15 tests
```

Tests run against mocks installed at the mainnet addresses the contract hardcodes (via `hardhat_setCode`), covering the full collateralized flow, oracle protections, the sequencer liveness fallback, and the Business Level system.
