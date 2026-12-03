#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/.."
repo=beckyeeky/Scripting
branch=feature/pixivreader-port
branch_ref="refs/heads/$branch"
remote_ref="refs/remotes/origin/$branch"
asset=Pix-Scripting.scripting
source_sha="$(git rev-parse --verify "${1:?Missing source commit}^{commit}")"
git fetch --tags origin "$branch_ref:$remote_ref"

# Reuse the tagged build if a run stopped after pushing it (or was rerun).
release_commit="$(git log "$remote_ref" -1 --fixed-strings --grep="Release-Source: $source_sha" --format=%H)"
if [[ -z "$release_commit" ]]; then
  if [[ "$(git rev-parse "$remote_ref")" != "$source_sha" ]]; then
    echo "Source $source_sha was superseded by a newer push."
    exit 0
  fi
  # Running manually from an already released commit just verifies that package.
  tag="$(git tag --points-at "$source_sha" --list 'v*-pixivreader' | sort -V | tail -1)"
  if [[ -n "$tag" ]]; then
    release_commit="$source_sha"
  fi
fi

if [[ -n "$release_commit" ]]; then
  git checkout --detach "$release_commit"
  version="$(node -p 'require("./Pix-Scripting/script.json").version')"
  tag="v$version-pixivreader"
  [[ "$(git rev-parse "refs/tags/$tag^{commit}")" == "$release_commit" ]]
  bash scripts/verify-release-package.sh --target-branch "$branch"
else
  git checkout --detach "$source_sha"
  git fetch --no-tags https://github.com/chaoscard/Scripting.git +refs/heads/main:refs/remotes/upstream/main
  version="$(node scripts/prepare-pixivreader-version.cjs)"
  tag="v$version-pixivreader"

  npm test
  node scripts/syntax-check.cjs
  bash scripts/build-release.sh --target-branch "$branch"
  (cd Release && sha256sum "$asset" > "$asset.sha256")
  git add Pix-Scripting/script.json Pix-Scripting/src/config.ts README.md "Release/$asset" "Release/$asset.sha256"
  git diff --cached --check
  git -c user.name='github-actions[bot]' \
    -c user.email='41898282+github-actions[bot]@users.noreply.github.com' \
    commit -m "发布 PixivReader $version" -m "Release-Source: $source_sha"

  # A normal fast-forward and atomic tag push prevent stale or partial updates.
  git tag "$tag"
  git push --atomic origin "HEAD:$branch_ref" "refs/tags/$tag"
  release_commit="$(git rev-parse HEAD)"
fi

(cd Release && sha256sum -c "$asset.sha256")
latest=false
if [[ "$(git ls-remote origin "$branch_ref" | cut -f1)" == "$release_commit" ]]; then
  latest=true
fi
if draft="$(gh release view "$tag" --repo "$repo" --json isDraft --jq .isDraft)"; then
  if [[ "$draft" == true ]]; then
    gh release upload "$tag" "Release/$asset" "Release/$asset.sha256" --clobber --repo "$repo"
    gh release edit "$tag" --draft=false --latest="$latest" --repo "$repo"
  fi
else
  gh release create "$tag" "Release/$asset" "Release/$asset.sha256" \
    --repo "$repo" --verify-tag --latest="$latest" --title "Pix-Scripting $version PixivReader" \
    --notes '在 Scripting App 中导入 Pix-Scripting.scripting。' --generate-notes
fi

verify_dir="$(mktemp -d)"
trap 'rm -rf "$verify_dir"' EXIT
gh release download "$tag" --repo "$repo" --pattern "$asset*" --dir "$verify_dir"
cmp "Release/$asset.sha256" "$verify_dir/$asset.sha256"
cmp "Release/$asset" "$verify_dir/$asset"
echo "Verified $tag on GitHub."
