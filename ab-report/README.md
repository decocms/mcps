# Painel A/B

## Project Description

**Painel A/B** is deco's panel for an A/B test between two versions of a store. It runs as a remote MCP App at `https://ab-report.deco.site/api/mcp`, one Worker for every Studio org and project, each project a tenant with its own data. The code lives in deco's internal monorepo (`apps/ab-report`); this folder only lists it in the registry.

### Purpose
- Tell, with a margin of error, whether the new version of the store converts more than the current one
- Follow orders, revenue and ticket of each side per day, the funnel per step and device, and the orders list with the side each order counts for
- Optionally, a daily AI reading of the same numbers, through deco's AI gateway

### Key Features
- 📊 Conversion = VTEX orders (without canceled and employee orders) ÷ GA4 visits, with the interval and a "proven" verdict
- 📅 Days in the store's own time zone (read from the GA4 property)
- 🧾 Orders list with cart → checkout side, coupons and promotions
- 🤖 Optional AI reading, capped per month

## Setup

Install it in each Studio project that runs a test. In the app's configuration, pick the project's **VTEX** connection (orders) and **Google Analytics 4** connection (visits per side). The panel reads them with the token of whoever opens it and keeps no credentials.

## License

Proprietary (deco).
