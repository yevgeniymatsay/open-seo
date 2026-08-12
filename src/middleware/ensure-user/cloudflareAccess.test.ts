import { beforeEach, describe, expect, it, vi } from "vitest";
import type * as Jose from "jose";

const mocks = vi.hoisted(() => ({
  env: {
    TEAM_DOMAIN: "https://team.cloudflareaccess.com",
    POLICY_AUD: "policy-aud",
    SERVICE_TOKEN_CLIENT_IDS: "allowed-client, second-client",
    SERVICE_TOKEN_DELEGATE_EMAIL: "delegate@example.com",
  },
  jwtVerify: vi.fn(),
  resolveServiceTokenContext: vi.fn(),
  resolveSharedWorkspaceContext: vi.fn(),
}));

vi.mock("cloudflare:workers", () => ({ env: mocks.env }));
vi.mock("jose", async (importOriginal) => ({
  ...(await importOriginal<typeof Jose>()),
  createRemoteJWKSet: vi.fn(() => vi.fn()),
  jwtVerify: mocks.jwtVerify,
}));
vi.mock("./delegated", () => ({
  resolveServiceTokenContext: mocks.resolveServiceTokenContext,
  resolveSharedWorkspaceContext: mocks.resolveSharedWorkspaceContext,
}));

import { resolveCloudflareAccessContext } from "./cloudflareAccess";

const requestHeaders = new Headers({
  "cf-access-jwt-assertion": "signed-access-token",
});

describe("resolveCloudflareAccessContext", () => {
  beforeEach(() => {
    mocks.resolveSharedWorkspaceContext.mockResolvedValue({
      userId: "interactive-user",
      userEmail: "person@example.com",
      emailVerified: true,
      organizationId: "shared-workspace",
    });
    mocks.resolveServiceTokenContext.mockResolvedValue({
      userId: "delegate-user",
      userEmail: "delegate@example.com",
      emailVerified: true,
      organizationId: "shared-workspace",
    });
  });

  it("resolves an interactive Access identity into the shared workspace", async () => {
    mocks.jwtVerify.mockResolvedValue({
      payload: { sub: "interactive-user", email: "person@example.com" },
    });

    await resolveCloudflareAccessContext(requestHeaders);

    expect(mocks.resolveSharedWorkspaceContext).toHaveBeenCalledWith(
      "interactive-user",
      "person@example.com",
    );
    expect(mocks.resolveServiceTokenContext).not.toHaveBeenCalled();
  });

  it("allows an allow-listed service token to act as the configured delegate", async () => {
    mocks.jwtVerify.mockResolvedValue({
      payload: { common_name: "allowed-client" },
    });

    await resolveCloudflareAccessContext(requestHeaders);

    expect(mocks.resolveServiceTokenContext).toHaveBeenCalledWith(
      "delegate@example.com",
    );
    expect(mocks.resolveSharedWorkspaceContext).not.toHaveBeenCalled();
  });

  it("rejects a service token that is not allow-listed", async () => {
    mocks.jwtVerify.mockResolvedValue({
      payload: { common_name: "unknown-client" },
    });

    await expect(
      resolveCloudflareAccessContext(requestHeaders),
    ).rejects.toMatchObject({ code: "UNAUTHENTICATED" });

    expect(mocks.resolveServiceTokenContext).not.toHaveBeenCalled();
    expect(mocks.resolveSharedWorkspaceContext).not.toHaveBeenCalled();
  });
});
