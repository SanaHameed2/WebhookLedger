import { describe, expect, it } from "vitest";
import { isBlockedIp, parseIPv6, validateDestinationUrl } from "./ssrf.js";

const reason = (u: string, o = {}) => { const r = validateDestinationUrl(u, o); return r.ok ? "ok" : r.reason; };

describe("validateDestinationUrl", () => {
  it("accepts normal public https URLs", () => {
    expect(reason("https://hooks.example.com/webhook")).toBe("ok");
    expect(reason("https://hooks.example.com:8443/x?y=1")).toBe("ok");
    expect(reason("https://8.8.8.8/hook")).toBe("ok");
  });

  it("rejects non-https unless explicitly allowed for development", () => {
    expect(reason("http://example.com/x")).toBe("scheme_not_allowed");
    expect(reason("ftp://example.com/x")).toBe("scheme_not_allowed");
    expect(reason("file:///etc/passwd")).toBe("scheme_not_allowed");
    expect(reason("gopher://example.com")).toBe("scheme_not_allowed");
    expect(reason("javascript:alert(1)")).toBe("scheme_not_allowed");
    expect(reason("http://example.com/x", { allowHttp: true })).toBe("ok");
  });

  it("rejects credentials in the URL", () => {
    expect(reason("https://user:pw@example.com/x")).toBe("credentials_not_allowed");
    expect(reason("https://user@example.com/x")).toBe("credentials_not_allowed");
  });

  it("blocks loopback, private, link-local and metadata IPv4 literals", () => {
    for (const h of ["127.0.0.1", "127.1.2.3", "10.0.0.1", "172.16.0.1", "172.31.255.255", "192.168.1.1", "169.254.169.254", "100.64.0.1", "0.0.0.0", "224.0.0.1", "255.255.255.255"]) {
      expect(reason(`https://${h}/x`), h).toBe("private_address");
    }
  });

  it("blocks alternative IPv4 encodings (decimal, hex, octal, short forms)", () => {
    for (const h of ["2130706433", "0x7f000001", "0x7f.0.0.1", "017700000001", "127.1", "0177.0.0.1", "2852039166"]) {
      expect(reason(`https://${h}/x`), h).toBe("private_address");
    }
  });

  it("blocks IPv6 loopback, ULA, link-local and IPv4-mapped/embedded forms", () => {
    for (const h of ["[::1]", "[::]", "[fd00::1]", "[fc00::1]", "[fe80::1]", "[::ffff:127.0.0.1]", "[::ffff:7f00:1]", "[::ffff:169.254.169.254]", "[64:ff9b::7f00:1]", "[2002:7f00:1::]", "[ff02::1]"]) {
      expect(reason(`https://${h}/x`), h).toBe("private_address");
    }
    expect(reason("https://[2606:4700:4700::1111]/x")).toBe("ok");
  });

  it("blocks internal hostnames, trailing-dot tricks and single-label names", () => {
    for (const h of ["localhost", "localhost.", "LOCALHOST", "app.localhost", "printer.local", "metadata.google.internal", "db.internal", "intranet", "router.lan"]) {
      expect(reason(`https://${h}/x`), h).toBe("host_not_allowed");
    }
  });

  it("restricts ports", () => {
    expect(reason("https://example.com:22/x")).toBe("port_not_allowed");
    expect(reason("https://example.com:6379/x")).toBe("port_not_allowed");
    expect(reason("https://example.com:443/x")).toBe("ok");
  });

  it("rejects garbage and oversized input", () => {
    expect(reason("not a url")).toBe("invalid_url");
    expect(reason("")).toBe("invalid_url");
    expect(reason("https://example.com/" + "a".repeat(2100))).toBe("too_long");
  });

  it("allowPrivateNetworks (dev only) permits localhost but still rejects credentials and bad schemes", () => {
    expect(reason("https://localhost:9999/x", { allowPrivateNetworks: true })).toBe("ok");
    expect(reason("https://u:p@localhost/x", { allowPrivateNetworks: true })).toBe("credentials_not_allowed");
    expect(reason("file:///x", { allowPrivateNetworks: true })).toBe("scheme_not_allowed");
  });
});

describe("isBlockedIp (used again at delivery time after DNS)", () => {
  it("allows public addresses", () => {
    expect(isBlockedIp("8.8.8.8")).toBe(false);
    expect(isBlockedIp("1.1.1.1")).toBe(false);
    expect(isBlockedIp("2606:4700:4700::1111")).toBe(false);
  });

  it("blocks private ranges at their exact boundaries", () => {
    expect(isBlockedIp("172.15.255.255")).toBe(false);
    expect(isBlockedIp("172.16.0.0")).toBe(true);
    expect(isBlockedIp("172.32.0.0")).toBe(false);
    expect(isBlockedIp("100.63.255.255")).toBe(false);
    expect(isBlockedIp("100.127.255.255")).toBe(true);
    expect(isBlockedIp("100.128.0.0")).toBe(false);
    expect(isBlockedIp("223.255.255.255")).toBe(false);
    expect(isBlockedIp("224.0.0.0")).toBe(true);
  });

  it("fails closed on unparseable input", () => {
    for (const bad of ["", "abc", "1.2.3", "1.2.3.4.5", "256.1.1.1", "01.2.3.4", "::g", "1::2::3", "fe80::1%eth0"]) expect(isBlockedIp(bad), bad).toBe(true);
  });

  it("parses IPv6 shorthand correctly", () => {
    expect(Array.from(parseIPv6("::1") ?? []).join(",")).toBe("0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,1");
    expect(parseIPv6("1:2:3:4:5:6:7:8")?.length).toBe(16);
    expect(parseIPv6("1:2:3:4:5:6:7:8:9")).toBeNull();
  });
});
