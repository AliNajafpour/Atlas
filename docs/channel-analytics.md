---
layout: default
title: Analyze Telegram channel views, reactions and paid Stars with Atlas
description: Ask Atlas for a Telegram channel report, check how it counts albums and missing metrics, and explore a public sample of 50 posts.
---

Which post got the most views, and which attracted the most paid Stars? In a [sample of 50 public posts](examples/durov-public.csv) from Pavel Durov’s channel, those were two different posts.

- [Post 541](https://t.me/durov/541) led on views at about **8.65 million**.
- [Post 564](https://t.me/durov/564) collected about **2.08 million Stars**, or **78%** of the 2.67 million shown across the sample.

![Public sample of 50 posts showing views, visible reactions and the concentration of paid Stars on post 564](images/durov-public.png)

The CSV records rounded counters from [Telegram’s public previews](https://t.me/s/durov?before=585). It counts only the regular reactions visible in those previews. A live report can return different numbers as counters change and the Telegram API supplies more detail.

## Run a report on a channel you follow

After [connecting Atlas](https://github.com/AliNajafpour/Atlas#quick-start), choose a public channel you've already joined. Replace `@example` with its username and send these requests separately.

> Give Atlas read-only access to @example for 15 minutes.

> Read the latest 50 messages from @example. Rank the top three posts by views and by regular reactions. Show paid Stars separately, link each post and flag missing counters.

Atlas can read up to 100 messages per call. An album counts as one post in the analysis, so 50 messages may yield fewer than 50 posts.

## Check the comparison

**Reactions per 100 views** uses only posts with both counters. Atlas divides the total regular reactions on those posts by their total views and multiplies by 100. It keeps paid Stars separate. Ask how many posts had both counters before comparing formats. A missing count means Telegram didn't supply it.

For a channel you administer and have pinned to an Atlas profile, use the managed channel tools. With the `analytics` permission enabled, try this request.

> Compare posts published in the last seven days with those from the previous seven. Include median views, reactions per 100 views and how many posts had both counts. Tell me if the archive covers both weeks.

If the archive is incomplete, ask Atlas to sync older posts before drawing conclusions. Each post's counters reflect its last measurement. Older posts have had longer to collect views.
