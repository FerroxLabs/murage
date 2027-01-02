# Sourced by the extended shard. Fetch only public snapshots needed by its selected tests.
stage_old_build() {
  local revision=$1 directory=$2
  shift 2
  git cat-file -e "$revision^{commit}" 2>/dev/null ||
    git fetch --no-tags --no-write-fetch-head --depth=1 origin "$revision" ||
    git fetch --no-tags --no-write-fetch-head --depth=1 https://github.com/FerroxLabs/murage.git "$revision"
  mkdir "$directory"
  git archive "$revision" "$@" | tar -x -C "$directory"
}
for file in "$@"; do
  case "$file" in
    --exclude) break ;;
    server/downgrade-102[678]-gate.test.ts)
      case "$file" in
        *1026*) revision=c970ad6377280e047db6edf625c501ae5e5a54da ;;
        *1027*) revision=6429acab367b161db0e38cc9e6e39353e06580bd ;;
        *1028*) revision=b040e3cb941d37fb3c98629d743bd0faad9331cf ;;
      esac
      tag=${file#server/downgrade-}
      tag=${tag%%-*}
      stage_old_build "$revision" ".downgrade-$tag-old-ci" server shared src scripts electron native testing package.json bot-library skills-library library skills tsconfig.json
      export "DOWNGRADE_${tag}_OLD_BUILD=.downgrade-$tag-old-ci"
      ;;
    server/memory/compat-v2-oldbuild.test.ts)
      stage_old_build 866f29c7bd72bfed28954770a8c5e5b786dba45a .memv2-compat-old-v2 server shared src scripts electron testing package.json
      export MEMV2_COMPAT_OLD_BUILD=.memv2-compat-old-v2
      ;;
    server/memcore-migrate-1025-api.test.ts|server/memcore-migrate-busy-1025-api.test.ts|server/memcore-migrate-crash-1025-api.test.ts|server/memcore-migrate-kept-1025-api.test.ts|server/memcore-stepback-refused-1026-api.test.ts)
      if [[ -z ${staged_1024:-} ]]; then
        stage_old_build 565c22581cdab74378fa60f1e015f48c2319c43a .memv2-compat-old-1024 server shared src/lib src/locales electron package.json
        staged_1024=1
      fi
      ;;
  esac
done
