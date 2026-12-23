// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// G1: the Cloud build channel, baked into the build. Nothing at run time can change it: no environment variable, no file
// in the user-data folder, no setting. A customer build ships "release" and talks only to the production control plane.
// The release lane makes a staging qualification build by writing STAGING_QUALIFICATION into this file before packaging;
// that build alone may turn Cloud on from the staging control plane, and never talks to production.

export const RELEASE = "release";
export const STAGING_QUALIFICATION = "staging-qualification";

/** The value this build was made with. The release lane rewrites this one line for a staging qualification build. */
export const CLOUD_BUILD_CHANNEL = RELEASE;

/** True only for a build made with the staging qualification channel baked in. */
export const isStagingQualification = (channel = CLOUD_BUILD_CHANNEL) => channel === STAGING_QUALIFICATION;
