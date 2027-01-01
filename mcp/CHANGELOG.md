# Changelog

## 0.6.0 (2027-01-01)

### Features

- feat(mcp): public store receipt page with file preview and on-chain payment
- feat(mcp): look up a store by intent id for public receipts
- feat(mcp): compact, expandable file rows in a fixed-height picker list

### Bug Fixes

- fix(mcp): link the Bosphor receipt instead of Etherscan

## 0.5.0 (2027-01-01)

### Features

- feat(mcp): compact, expandable file rows in a fixed-height picker list

## 0.4.0 (2027-01-01)

### Features

- feat(mcp): allow a per-user store limit

### Bug Fixes

- fix(mcp): link only Etherscan and Walruscan, never raw aggregator URLs
- fix(mcp): stop the picker from posting a chat message in the user's name

## 0.3.1 (2027-01-01)

### Bug Fixes

- fix(mcp): stop the picker from posting a chat message in the user's name

## 0.3.0 (2027-01-01)

### Features

- feat(mcp): show each picked file's round-trip as a stepper with live links
- feat(mcp): return step progress from store_status and share one relayer feed read
- feat(mcp): describe a store's round-trip as followable steps

## 0.2.3 (2027-01-01)

### Bug Fixes

- fix(mcp): never make the assistant ask for ids or sizes

## 0.2.2 (2027-01-01)

### Bug Fixes

- fix(mcp): keep pickers cached before multi-file support working
- fix(mcp): version the picker URI so hosts drop a cached picker

## 0.2.1 (2027-01-01)

### Bug Fixes

- fix(mcp): follow the host's dark mode in the file picker

## 0.2.0 (2027-01-01)

### Features

- feat(mcp): multi-file picker with per-file progress
- feat(mcp): store several picked files in one call
- feat(mcp): replace single-use upload slots with reusable upload sessions
- feat(mcp): serialize a user's funding and submits so stores can run in parallel

### Bug Fixes

- fix(mcp): wait until a faucet top-up is visible before submitting
- fix(mcp): retry a submit that failed at gas estimation after funding

## 0.1.3 (2027-01-01)

### Bug Fixes

- fix(mcp): wait until a faucet top-up is visible before submitting
- fix(mcp): retry a submit that failed at gas estimation after funding

## 0.1.2 (2027-01-01)

### Bug Fixes

- fix(mcp): shorten the consent note on data use

## 0.1.1 (2027-01-01)

### Bug Fixes

- fix(mcp): leave team accounts out of the KPI export instead
- fix(mcp): let Bosphor team accounts use the trial

## 0.1.0 (2027-01-01)

### Features

- feat(mcp): hosted MCP connector at mcp.bosphor.xyz for Claude, ChatGPT and Gemini
- feat(mcp): OAuth 2.1 authorization server with GitHub sign-in, consent and eligibility policy
- feat(mcp): per-user Sepolia burner wallets, sealed at rest, funded by a dedicated MCP faucet
- feat(mcp): priced stores through the Bosphor SDK with app id bosphor-mcp, 10 per account
- feat(mcp): in-chat file picker (MCP Apps), ChatGPT attachments, text and https link stores
- feat(mcp): store status with explorer links, file list and read-back from Walrus
- feat(mcp): landing page in the dApp theme, Prometheus metrics and KPI export
