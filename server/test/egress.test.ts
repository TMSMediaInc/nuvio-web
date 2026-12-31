import { describe, expect, it } from "vitest";
import { resolveTarget } from "../src/lib/egress.js";

describe("outbound targets", () => {
  it("allows public addresses on web and high ports", async () => {
    for (const url of ["https://1.1.1.1/", "http://1.1.1.1:8080/a.mkv", "https://1.1.1.1:2083/"]) {
      await expect(resolveTarget(url)).resolves.toBeTruthy();
    }
  });
  it("refuses other low ports", async () => {
    for (const url of ["http://1.1.1.1:22/", "http://1.1.1.1:25/"]) await expect(resolveTarget(url)).rejects.toThrow("port");
  });
  it("refuses the home network and the server itself on any port", async () => {
    for (const host of ["127.0.0.1", "192.168.1.1", "10.0.0.1", "172.17.0.1", "169.254.169.254", "100.64.0.1", "[::1]", "[::ffff:192.168.1.1]", "[fd00::1]", "2130706433", "0x7f.1"]) {
      for (const port of ["", ":8006", ":8080"]) await expect(resolveTarget(`http://${host}${port}/`), host + port).rejects.toThrow("private");
    }
  });
});
