# Dam Secure Sizer

Dam Secure Sizer is a customer-run Docker tool that produces the repository
facts Dam Secure needs to size your repos. You run it on your own machine,
then decide whether to share the CSV. Dam Secure never gets access to your
repositories.

## Quick Start

1. Create a GitHub PAT:
   [fine-grained personal access token](https://github.com/settings/personal-access-tokens/new).
   Grant read-only **Metadata**, **Contents**, and **Pull requests**.
2. Put this in `.sizer.env`.

```text
GHPAT=github_pat_...
```

```bash
docker run --rm \
  --env-file .sizer.env \
  ghcr.io/dam-secure/sizer-cli:latest \
  > sized.csv
```

Progress is printed to stderr. `sized.csv` stays empty until the run finishes.
Send that file to your Dam Secure contact.

By default the sizer considers every repository the token can see.

## Azure DevOps

Same image. Create an organization-scoped PAT at
`https://dev.azure.com/<organisation>/_usersSettings/tokens` with read-only
**Code** and **Project and Team**. Put this in `.sizer.env`:

```text
AZURE_DEVOPS_ORG=<organisation>
AZURE_DEVOPS_PAT=<pat>
```

```bash
docker run --rm \
  --env-file .sizer.env \
  ghcr.io/dam-secure/sizer-cli:latest \
  > sized.csv
```

Azure differences:

- `--scope` is a project name
- `--repos` uses `project/repo`
- PR size columns are `-1` (Azure does not return line counts)
- Pass `--provider azure` only if GitHub credentials are also in `.sizer.env`

## GitLab

Coming soon.

## Bitbucket

Coming soon.

## Output

CSV is the artifact to share.

```text
full_name, size_kb, last_pr_at,
prs_last_1w, prs_last_4w, prs_last_3m, prs_last_12m, prs_last_24m,
pr_authors_last_1w, pr_authors_last_4w, pr_authors_last_3m,
pr_authors_last_12m, pr_authors_last_24m, avg_pr_size_last_4w,
median_pr_size_last_4w,
total_files, excluded_global, excluded_repo, counted_files,
truncated, has_damsecure_ignore, damsecure_ignore_lines,
last_commit_at, commits_last_4w, commits_last_13w, commits_last_52w,
committers_last_4w, committers_last_13w, committers_last_52w,
activity_unavailable, error
```

PR windows count pull requests created in the last 1 week, 4 weeks, 3 months,
12 months, and 24 months. On GitHub, `avg_pr_size_last_4w` and
`median_pr_size_last_4w` are additions + deletions over the last 4 weeks
(1,000 added and 1,000 removed is a 2,000-line PR). Azure reports `-1` for
those two columns.

## Privacy

- The container talks only to GitHub or Azure DevOps.
- Nothing phones home to Dam Secure.
- Clones fetch git metadata, not source file contents, and are deleted after
  each repo.
- The PAT is redacted from logs if a clone URL ever leaks.

## More examples

Preview the repo list without cloning:

```bash
docker run --rm --env-file .sizer.env \
  ghcr.io/dam-secure/sizer-cli:latest \
  --list-only > repos.csv
```

Restrict to one GitHub owner, or one Azure project:

```bash
docker run --rm --env-file .sizer.env \
  ghcr.io/dam-secure/sizer-cli:latest \
  --scope <owner>
```

Size an explicit list. Named repos are included even if archived, forked, or
empty:

```bash
docker run --rm --env-file .sizer.env \
  ghcr.io/dam-secure/sizer-cli:latest \
  --repos <owner>/api,<owner>/web \
  > sized.csv
```

Skip repos:

```bash
docker run --rm --env-file .sizer.env \
  ghcr.io/dam-secure/sizer-cli:latest \
  --ignore-repos <owner>/legacy,<owner>/demo
```

Aggregate by PR author:

```bash
docker run --rm --env-file .sizer.env \
  -v "$PWD:/out" \
  ghcr.io/dam-secure/sizer-cli:latest \
  --authors --output /out/authors.csv
```

Interactive repo picker (`-it` required):

```bash
docker run --rm -it --env-file .sizer.env \
  ghcr.io/dam-secure/sizer-cli:latest \
  --interactive
```

Write into a mounted directory:

```bash
docker run --rm --env-file .sizer.env \
  -v "$PWD:/out" \
  ghcr.io/dam-secure/sizer-cli:latest \
  --output /out/sized.csv
```

All flags:

```bash
docker run --rm ghcr.io/dam-secure/sizer-cli:latest --help
```

After the run, revoke the GitHub token:
https://github.com/settings/personal-access-tokens

## License

MIT. See [LICENSE](./LICENSE).
