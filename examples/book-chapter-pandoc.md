---
title: "Chapter 4 — Feedback Loops That Scale"
chapter: 4
lang: en-US
---

# Feedback Loops That Scale {#ch-feedback-loops}

`#index[Feedback loop]`{=typst}

Every engineering organization runs on feedback loops`#index[Feedback loop]`{=typst}, whether or not anyone designed them. A pull request waits for review, a deploy waits for a green build, a product manager waits for usage data. The length of each wait quietly sets the pace of learning for the whole team.

This chapter argues that **loop latency**, not individual speed, is the constraint most teams should attack first. We will look at three loops — code review, continuous integration, and customer feedback — and at the trade-offs involved in shortening each one.[^ch4-1]

::: info
**Key idea:** A team that learns twice as fast does not need to be twice as smart. It needs half the waiting.
:::

## The Review Queue

Imagine two teams of equal skill. Team A reviews pull requests within an hour; Team B averages two days. Within a quarter, Team B's engineers have adapted: they batch changes into larger pull requests to "make the wait worth it." Larger changes are harder to review, so review gets slower still. This is a *reinforcing loop*, and it rarely corrects itself without deliberate intervention.

Practical levers that shorten the review loop:

1. Agree on a review-time service level (for example, first response within four working hours).
2. Keep changes small enough to review in one sitting — roughly 200 lines of meaningful diff.
3. Rotate a daily "review buddy" so no request sits unowned.
4. Automate style and lint feedback so humans spend attention on design.

![Figure 4.1 — Review latency versus change size across 40 teams](images/fig-4-1-review-latency.png){#fig-4-1 width=80%}

<span class="small">_Figure 4.1 — Median review latency grows faster than linearly with change size._</span>

```{=typst}
#parbreak()
```

## Continuous Integration as a Contract

A build pipeline is a promise: *if it is green, it is safe to merge.* When builds are slow or flaky, engineers stop trusting that promise and start re-running jobs "just in case," which consumes the very capacity that makes builds slow. Treat a flaky test as a production incident in miniature.

| Signal | Healthy target | Warning sign |
|---|---|---|
| Median CI duration | under 10 minutes | over 25 minutes |
| Flaky test rate | below 1% of runs | above 5% of runs |
| Time to fix a red main branch | under 30 minutes | over half a day |

```bash
# Measure the median duration of the last 200 successful CI runs
gh run list --status success --limit 200 --json durationMs \
  | jq '[.[].durationMs] | sort | .[length/2|floor] / 60000'
```

> "You cannot improve what you cannot see, and you cannot see what takes a week to arrive."
> — a staff engineer interviewed for this book

## Closing the Customer Loop

The slowest loop in most companies is the one that matters most: from shipping a change to learning whether it helped anyone. Feature flags, staged rollouts, and lightweight in-product surveys can shrink that loop from months to days. The goal is not more data but *faster* data — evidence that arrives while the people who made the decision still remember why they made it.[^ch4-2]

::: warning
Shortening a loop without improving its signal quality only helps you make mistakes faster.
:::

Further reading: the [DORA research program](https://dora.dev/research/) publishes annual data on delivery performance, and the chapter on value-stream mapping in *Team Topologies* shows how to make hidden waits visible.

[^ch4-1]: The three loops are deliberately ordered from the most local (one engineer and one reviewer) to the most global (the whole company and its customers).

[^ch4-2]: See Forsgren, Humble, and Kim, *Accelerate* (IT Revolution, 2018), chapter 2, for the measurement framework behind these claims.
