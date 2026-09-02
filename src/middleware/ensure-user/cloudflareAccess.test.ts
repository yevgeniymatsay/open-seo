import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  env: {
    TEAM_DOMAIN: "https://rezora.cloudflareaccess.com",
    POLICY_AUD: "audience",
    SERVICE_TOKEN_CLIENT_IDS: "",
    SERVICE_TOKEN_DELEGATE_EMAIL: "",
  },
  jwtVerify: vi.fn(),
  resolveSharedWorkspaceContext: vi.fn(),
  resolveServiceTokenSharedWorkspaceContext: vi.fn(),
}));

vi.mock("cloudflare:workers", () => ({ env: mocks.env }));
vi.mock("jose", () => ({
  createRemoteJWKSet: vi.fn(() => "jwks"),
  jwtVerify: mocks.jwtVerify,
}));
vi.mock("./delegated", () => ({
  resolveSharedWorkspaceContext: mocks.resolveSharedWorkspaceContext,
  resolveServiceTokenSharedWorkspaceContext:
    mocks.resolveServiceTokenSharedWorkspaceContext,
}));

import { resolveCloudflareAccessContext } from "./cloudflareAccess";

const headers = new Headers({ "cf-access-jwt-assertion": "signed-token" });

describe("Cloudflare Access identity resolution", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.env.SERVICE_TOKEN_CLIENT_IDS = "";
    mocks.env.SERVICE_TOKEN_DELEGATE_EMAIL = "";
  });

  it("keeps ordinary Access users in the shared workspace", async () => {
    mocks.jwtVerify.mockResolvedValue({
      payload: { sub: "user-1", email: "owner@example.com" },
    });
    mocks.resolveSharedWorkspaceContext.mockResolvedValue({ userId: "user-1" });

    await expect(resolveCloudflareAccessContext(headers)).resolves.toEqual({
      userId: "user-1",
    });
    expect(mocks.resolveSharedWorkspaceContext).toHaveBeenCalledWith(
      "user-1",
      "owner@example.com",
    );
  });

  it("allows only configured service-token client ids to use the delegate", async () => {
    mocks.env.SERVICE_TOKEN_CLIENT_IDS = "client-a, client-b";
    mocks.env.SERVICE_TOKEN_DELEGATE_EMAIL = "owner@example.com";
    mocks.jwtVerify.mockResolvedValue({ payload: { common_name: "client-b" } });
    mocks.resolveServiceTokenSharedWorkspaceContext.mockResolvedValue({
      userId: "delegate-user",
    });

    await expect(resolveCloudflareAccessContext(headers)).resolves.toEqual({
      userId: "delegate-user",
    });
    expect(
      mocks.resolveServiceTokenSharedWorkspaceContext,
    ).toHaveBeenCalledWith("owner@example.com");
  });

  it("rejects an unlisted or identity-less service token", async () => {
    mocks.env.SERVICE_TOKEN_CLIENT_IDS = "client-a";
    mocks.env.SERVICE_TOKEN_DELEGATE_EMAIL = "owner@example.com";
    mocks.jwtVerify.mockResolvedValue({ payload: { common_name: "client-b" } });

    await expect(resolveCloudflareAccessContext(headers)).rejects.toMatchObject(
      {
        code: "UNAUTHENTICATED",
      },
    );
    expect(
      mocks.resolveServiceTokenSharedWorkspaceContext,
    ).not.toHaveBeenCalled();
  });
});
