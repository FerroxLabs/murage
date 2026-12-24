// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Ferrox Labs
import { registerToolControls, registerToolRoundLoop } from "../testing/openai-chat-tools.fixture.ts";

registerToolRoundLoop("openai-compat");
registerToolControls();
