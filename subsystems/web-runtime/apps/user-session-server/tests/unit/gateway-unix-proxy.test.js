import { afterEach, describe, expect, test } from "bun:test";
import { proxyUnix } from "../../src/gateway/Proxy.js";

const originalFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = originalFetch; });

describe("Unix socket proxy", () => {
  test("forwards streams through a fixed socket and strips client identity", async () => {
    let target;
    let options;
    globalThis.fetch = async (url, init) => {
      target = url;
      options = init;
      return new Response("streamed", { headers: { connection: "close", "x-upstream": "yes" } });
    };
    const request = new Request("http://gateway/rpc?q=1", {
      method: "POST",
      headers: { authorization: "Bearer secret", cookie: "appmage_session=secret; app=value", "x-appmage-uid": "0", "x-appmage-user": "root" },
      body: "request body",
    });
    const response = await proxyUnix(request, "/run/appmage/sessions/1000/runtime.sock", { uid: "1000", user: "ada", userId: "u-1", appId: "core" });

    expect(target).toBe("http://appmage.local/rpc?q=1");
    expect(options.unix).toBe("/run/appmage/sessions/1000/runtime.sock");
    expect(options.headers.get("x-appmage-uid")).toBe("1000");
    expect(options.headers.get("x-appmage-user")).toBe("ada");
    expect(options.headers.get("x-appmage-user-id")).toBe("u-1");
    expect(options.headers.get("x-appmage-app-id")).toBe("core");
    expect(options.headers.get("authorization")).toBeNull();
    expect(options.headers.get("cookie")).toBe("app=value");
    expect(await new Response(options.body).text()).toBe("request body");
    expect(response.headers.get("connection")).toBeNull();
    expect(await response.text()).toBe("streamed");
  });
});
