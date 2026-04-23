#!/usr/bin/env bash
# Oracle reclaims idle A1.Flex instances (<20% 95p CPU over 7d).
# This burns ~3s of CPU every hour to keep the 95p above that threshold.
exec openssl speed -seconds 3 rsa2048 >/dev/null 2>&1
