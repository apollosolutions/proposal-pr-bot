// proposal-pr-bot — entry point.
//
// Looks up (by deterministic display name) or creates an Apollo GraphOS
// schema proposal for the current pull request, publishes the PR-branch
// schema as a revision, and posts a sticky comment on the PR with the link.

import { readFile } from "node:fs/promises";
import { env } from "node:process";

const input = (name) => {
  // GitHub composite actions expose inputs as INPUT_<NAME> with dashes preserved
  // and node receiving them via env. Try both common spellings.
  const upper = `INPUT_${name.toUpperCase()}`;
  return env[upper] ?? env[upper.replace(/-/g, "_")] ?? "";
};

const required = (name) => {
  const v = input(name);
  if (!v) throw new Error(`Missing required input: ${name}`);
  return v;
};

const setOutput = (name, value) => {
  if (env.GITHUB_OUTPUT) {
    // multiline-safe heredoc form
    const delim = `EOF_${Math.random().toString(36).slice(2)}`;
    return import("node:fs").then((fs) =>
      fs.appendFileSync(
        env.GITHUB_OUTPUT,
        `${name}<<${delim}\n${value ?? ""}\n${delim}\n`,
      ),
    );
  }
  console.log(`::set-output name=${name}::${value ?? ""}`);
};

const apolloFetch = async (endpoint, key, query, variables) => {
  const res = await fetch(endpoint, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Api-Key": key,
      "apollographql-client-name": "proposal-pr-bot",
      "apollographql-client-version": "0.1.0",
    },
    body: JSON.stringify({ query, variables }),
  });
  if (!res.ok) {
    throw new Error(`Apollo API HTTP ${res.status}: ${await res.text()}`);
  }
  const body = await res.json();
  if (body.errors?.length) {
    throw new Error(`Apollo API errors: ${JSON.stringify(body.errors)}`);
  }
  return body.data;
};

const githubFetch = async (path, init = {}) => {
  const token = env.GITHUB_TOKEN;
  if (!token) throw new Error("GITHUB_TOKEN is not set");
  const res = await fetch(`https://api.github.com${path}`, {
    ...init,
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${token}`,
      "X-GitHub-Api-Version": "2022-11-28",
      ...(init.headers ?? {}),
    },
  });
  if (!res.ok) {
    throw new Error(`GitHub ${res.status} ${init.method ?? "GET"} ${path}: ${await res.text()}`);
  }
  return res.status === 204 ? null : res.json();
};

const loadEvent = async () => {
  if (!env.GITHUB_EVENT_PATH) return null;
  try {
    return JSON.parse(await readFile(env.GITHUB_EVENT_PATH, "utf8"));
  } catch {
    return null;
  }
};

const splitGraphRef = (ref) => {
  const at = ref.indexOf("@");
  if (at < 0) throw new Error(`graph-ref must be in graphId@variant form, got "${ref}"`);
  return { graphId: ref.slice(0, at), variantName: ref.slice(at + 1) };
};

// The Platform API surface for proposals is documented at
// https://www.apollographql.com/docs/graphos/platform-api/. These operations
// mirror the public schema; update operation/field names if the API changes.

const FIND_PROPOSAL = /* GraphQL */ `
  query FindProposal($graphId: ID!, $variantName: String!, $displayName: String!) {
    graph(id: $graphId) {
      proposals(filterBy: { displayName: $displayName, variants: [$variantName] }, first: 1) {
        nodes {
          id
          displayName
          status
          frontendUrlRoot
          backingVariant {
            name
          }
        }
      }
    }
  }
`;

const CREATE_PROPOSAL = /* GraphQL */ `
  mutation CreateProposal($graphId: ID!, $input: CreateProposalInput!) {
    graph(id: $graphId) {
      createProposal(input: $input) {
        __typename
        ... on GraphVariant {
          id
          name
          proposal {
            id
            displayName
            frontendUrlRoot
            status
          }
        }
        ... on PermissionError {
          message
        }
        ... on ValidationError {
          message
        }
      }
    }
  }
`;

const PUBLISH_REVISION = /* GraphQL */ `
  mutation PublishProposalRevision(
    $proposalId: ID!
    $input: PublishProposalSubgraphsInput!
  ) {
    proposal(id: $proposalId) {
      publishSubgraphs(input: $input) {
        __typename
        ... on ProposalMutationResult {
          proposal {
            id
            displayName
            frontendUrlRoot
            status
          }
        }
        ... on PermissionError {
          message
        }
        ... on ValidationError {
          message
        }
      }
    }
  }
`;

const unwrapUnionOrThrow = (op, result) => {
  if (!result) {
    throw new Error(`Apollo API returned no payload for ${op} — check graph-ref and APOLLO_KEY scope.`);
  }
  if (result.message) {
    throw new Error(`Apollo API ${op} failed (${result.__typename ?? "error"}): ${result.message}`);
  }
  return result;
};

const findExistingComment = async (owner, repo, prNumber, marker) => {
  const list = await githubFetch(
    `/repos/${owner}/${repo}/issues/${prNumber}/comments?per_page=100`,
  );
  return list.find((c) => c.body?.includes(marker));
};

const upsertComment = async (owner, repo, prNumber, marker, body) => {
  const existing = await findExistingComment(owner, repo, prNumber, marker);
  const fullBody = `${marker}\n${body}`;
  if (existing) {
    await githubFetch(`/repos/${owner}/${repo}/issues/comments/${existing.id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ body: fullBody }),
    });
    return "updated";
  }
  await githubFetch(`/repos/${owner}/${repo}/issues/${prNumber}/comments`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ body: fullBody }),
  });
  return "created";
};

const main = async () => {
  const apolloKey = env.APOLLO_KEY;
  if (!apolloKey) throw new Error("APOLLO_KEY env var is required.");

  const graphRef = required("graph-ref");
  const subgraphName = required("subgraph-name");
  const schemaFile = required("schema-file");
  const endpoint = input("api-endpoint") || "https://graphql.api.apollographql.com/api/graphql";
  const marker = input("comment-marker") || "<!-- apollosolutions/proposal-pr-bot -->";

  const { graphId, variantName } = splitGraphRef(graphRef);
  const event = await loadEvent();
  const pr = event?.pull_request;
  if (!pr) {
    console.log("No pull_request payload found; nothing to do.");
    return;
  }

  const repoFull = env.GITHUB_REPOSITORY ?? "";
  const [owner, repo] = repoFull.split("/");
  if (!owner || !repo) throw new Error("GITHUB_REPOSITORY missing");

  const displayName = input("proposal-name") || `pr-${pr.number}`;
  const summary = (input("summary") || pr.body || `Auto-generated from PR #${pr.number}: ${pr.title}`).slice(
    0,
    2000,
  );
  const schemaSdl = await readFile(schemaFile, "utf8");

  console.log(`Looking up proposal "${displayName}" on ${graphRef}…`);
  const findResult = await apolloFetch(endpoint, apolloKey, FIND_PROPOSAL, {
    graphId,
    variantName,
    displayName,
  });
  const existing = findResult?.graph?.proposals?.nodes?.[0];

  let proposal;
  let status;
  if (existing) {
    console.log(`Found existing proposal ${existing.id}; publishing new revision.`);
    const publishResult = await apolloFetch(endpoint, apolloKey, PUBLISH_REVISION, {
      proposalId: existing.id,
      input: {
        subgraphInputs: [
          { name: subgraphName, activePartialSchema: { sdl: schemaSdl } },
        ],
        summary,
        revision: `${pr.head.sha.slice(0, 7)}`,
      },
    });
    const publishUnion = unwrapUnionOrThrow(
      "publishSubgraphs",
      publishResult?.proposal?.publishSubgraphs,
    );
    proposal = publishUnion.proposal ?? existing;
    status = "updated";
  } else {
    console.log(`No existing proposal; creating new one against ${variantName}.`);
    const createResult = await apolloFetch(endpoint, apolloKey, CREATE_PROPOSAL, {
      graphId,
      input: {
        displayName,
        description: summary,
        sourceVariantName: variantName,
        subgraphInputs: [
          { name: subgraphName, activePartialSchema: { sdl: schemaSdl } },
        ],
      },
    });
    const createUnion = unwrapUnionOrThrow(
      "createProposal",
      createResult?.graph?.createProposal,
    );
    proposal = createUnion.proposal;
    status = "created";
  }

  if (!proposal) {
    throw new Error("Apollo API did not return a proposal payload — check graph-ref and APOLLO_KEY scope.");
  }

  const url = proposal.frontendUrlRoot
    ? `${proposal.frontendUrlRoot.replace(/\/$/, "")}/proposals/${proposal.id}`
    : `https://studio.apollographql.com/graph/${graphId}/proposals/${proposal.id}`;

  await setOutput("proposal-id", proposal.id);
  await setOutput("proposal-url", url);
  await setOutput("status", status);

  const body = [
    `### Apollo GraphOS Schema Proposal`,
    ``,
    `**Subgraph:** \`${subgraphName}\``,
    `**Status:** \`${proposal.status ?? status}\``,
    ``,
    `[View proposal in Apollo Studio →](${url})`,
    ``,
    `<sub>Updated by [proposal-pr-bot](https://github.com/apollosolutions/proposal-pr-bot) on every push to this PR.</sub>`,
  ].join("\n");

  const commentOp = await upsertComment(owner, repo, pr.number, marker, body);
  console.log(`PR comment ${commentOp}; proposal ${status}: ${url}`);
};

main().catch((err) => {
  console.error(err.stack ?? err.message ?? String(err));
  process.exit(1);
});
