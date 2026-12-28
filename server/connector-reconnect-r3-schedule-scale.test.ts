// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// The same dispatch on 100,000 retained runs. One such history takes about 3.7 GB, so these two rows have a process of their own.
import { it } from "vitest";
import { expectBoundedVisits } from "./testing/connector-schedule-history-fixture.ts";

it.each([100_000].flatMap(count => [false, true].map(scheduled => ({ count, scheduled }))))(
  "R4 B3 real dispatch visits bounded records with $count retained runs (scheduled=$scheduled)", ({ count, scheduled }) => expectBoundedVisits(count, scheduled));
