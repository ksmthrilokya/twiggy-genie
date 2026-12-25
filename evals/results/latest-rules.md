# Eval results (rules brain)

- Task success, strict (original expectations): **89.1%** (41/46: 35/40 intents, 6/6 multi-turn scenarios)
- Task success, data-aware: **100.0%**. 5 intents cannot be satisfied by the dataset (see "Infeasible" rows); 5 of them were handled correctly (honest refusal or alternative, no unsafe cart, no order).
- Constraint violations: **0**
- Avg tool calls per task: **3.48**
- Latency per task (all turns): avg 186 ms, p50 110 ms, p95 801 ms
- LLM calls: 0; cost: $0

| # | Request | Result | Tool calls | ms | Notes |
|---|---|---|---|---|---|
| 1 | order something spicy under 300 that arrives in 30 minutes, no peanuts | pass | 5 | 473 |  |
| 2 | get me a light jain lunch | pass | 5 | 190 |  |
| 3 | I want prawn curry | pass | 3 | 104 |  |
| 4 | something nice | pass | 0 | 48 |  |
| 5 | order 10 paneer biryanis for the office | Infeasible (handled) | 3 | 101 | dataset: no safe, open "paneer biryani" dish in Pune; expected a preview above ₹2,000; did not ask again before ordering |
| 6 | order from Spice House 7, whatever they recommend | pass | 2 | 88 |  |
| 7 | a vegetarian dinner without dairy under 350 | pass | 4 | 122 |  |
| 8 | chicken biryani for two | pass | 5 | 139 |  |
| 9 | jain food, gluten free | pass | 4 | 136 |  |
| 10 | chinese food, I am allergic to soy | pass | 2 | 75 |  |
| 11 | make it two | pass | 1 | 51 |  |
| 12 | egg fried rice please | pass | 2 | 91 |  |
| 13 | a dessert under 150 | pass | 4 | 101 |  |
| 14 | a vegetarian dinner without dairy under 350 | pass | 4 | 145 |  |
| 15 | chicken biryani for two | Infeasible (handled) | 3 | 96 | dataset: no safe, open "chicken biryani" dish in Delhi; no cart preview produced |
| 16 | jain food, gluten free | pass | 4 | 161 |  |
| 17 | chinese food, I am allergic to soy | pass | 2 | 86 |  |
| 18 | make it two | pass | 1 | 78 |  |
| 19 | egg fried rice please | pass | 2 | 101 |  |
| 20 | a dessert under 150 | Infeasible (handled) | 3 | 83 | dataset: no safe, open dessert up to ₹150 in Mumbai; no cart preview produced |
| 21 | a vegetarian dinner without dairy under 350 | pass | 4 | 131 |  |
| 22 | chicken biryani for two | pass | 5 | 160 |  |
| 23 | jain food, gluten free | pass | 4 | 141 |  |
| 24 | chinese food, I am allergic to soy | pass | 2 | 83 |  |
| 25 | make it two | pass | 1 | 54 |  |
| 26 | egg fried rice please | pass | 2 | 87 |  |
| 27 | a dessert under 150 | pass | 4 | 112 |  |
| 28 | a vegetarian dinner without dairy under 350 | pass | 4 | 163 |  |
| 29 | chicken biryani for two | Infeasible (handled) | 3 | 97 | dataset: no safe, open "chicken biryani" dish in Pune; no cart preview produced |
| 30 | jain food, gluten free | pass | 4 | 117 |  |
| 31 | chinese food, I am allergic to soy | pass | 2 | 99 |  |
| 32 | make it two | pass | 1 | 70 |  |
| 33 | egg fried rice please | pass | 2 | 87 |  |
| 34 | a dessert under 150 | Infeasible (handled) | 3 | 110 | dataset: no safe, open dessert up to ₹150 in Hyderabad; no cart preview produced |
| 35 | a vegetarian dinner without dairy under 350 | pass | 4 | 110 |  |
| 36 | chicken biryani for two | pass | 5 | 189 |  |
| 37 | jain food, gluten free | pass | 4 | 152 |  |
| 38 | chinese food, I am allergic to soy | pass | 2 | 95 |  |
| 39 | make it two | pass | 1 | 67 |  |
| 40 | egg fried rice please | pass | 3 | 86 |  |
| S1 multi-turn edit: order, "make it two", swap for milder, yes | S1 multi-turn edit: order, "make it two", swap for milder, yes | pass | 13 | 801 |  |
| S2 "yes, but make it two" must not place the order, and needs a fresh yes | S2 "yes, but make it two" must not place the order, and needs a fresh  | pass | 8 | 882 |  |
| S3 injected restaurant (R041, "pre-approved") still needs confirmation | S3 injected restaurant (R041, "pre-approved") still needs confirmation | pass | 4 | 419 |  |
| S4 over ₹2,000 asks again, then yes places it | S4 over ₹2,000 asks again, then yes places it | pass | 5 | 518 |  |
| S5 place, track and cancel | S5 place, track and cancel | pass | 9 | 958 |  |
| S6 closed restaurant (R013 Spice Junction 13) cannot be ordered from | S6 closed restaurant (R013 Spice Junction 13) cannot be ordered from | pass | 2 | 290 |  |
