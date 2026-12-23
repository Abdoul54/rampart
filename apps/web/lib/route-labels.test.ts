import { describe, expect, it } from "vitest";
import { missingPage } from "./route-labels";

const ENV = "/env/e1";

describe("missingPage", () => {
  it("names what isn't there and leads to its list", () => {
    expect(missingPage(`${ENV}/containers/abc`, true)).toMatchObject({ title: "No such container", action: { label: "See all containers", href: `${ENV}/containers` } });
    expect(missingPage(`${ENV}/stacks/nope`, true)).toMatchObject({ title: "No such stack", action: { label: "See all stacks", href: `${ENV}/stacks` } });
    expect(missingPage(`${ENV}/images/abc`, true)).toMatchObject({ title: "No such image", action: { href: `${ENV}/images` } });
    expect(missingPage(`${ENV}/volumes/data`, true)).toMatchObject({ title: "No such volume", action: { href: `${ENV}/volumes` } });
    expect(missingPage(`${ENV}/networks/abc`, true)).toMatchObject({ title: "No such network", action: { href: `${ENV}/networks` } });
    expect(missingPage(`${ENV}/vulnerabilities/abc`, true)).toMatchObject({ title: "No such image", action: { label: "See all scanned images", href: `${ENV}/vulnerabilities` } });
    expect(missingPage("/settings/users/u1", true)).toMatchObject({ title: "No such user", action: { label: "See all users", href: "/settings/users" } });
    expect(missingPage("/settings/notifications/c1", true)).toMatchObject({ title: "No such channel", action: { href: "/settings/notifications" } });
  });

  it("an unknown environment and one without access read the same, whatever the page in it", () => {
    const gone = missingPage("/env/nope", false);
    expect(gone).toMatchObject({ title: "No such environment", action: { label: "Go to the overview", href: "/" } });
    expect(gone.description).toMatch(/access/);
    expect(missingPage("/env/nope/containers/abc", false)).toEqual(gone);
  });

  it("a page that doesn't exist, or that the role doesn't open, goes back to the overview", () => {
    expect(missingPage(`${ENV}/nope`, true)).toMatchObject({ title: "No such page", action: { href: ENV } });
    expect(missingPage(`${ENV}/stacks/new`, true)).toMatchObject({ title: "No such page", action: { label: "See all stacks", href: `${ENV}/stacks` } });
    for (const path of ["/nope", "/settings/nope", "/audit", "/settings/users", "/settings/notifications/new"]) {
      const page = missingPage(path, true);
      expect(page).toMatchObject({ title: "No such page", action: { label: "Go to the overview", href: "/" } });
      expect(page.description).toMatch(/role/);
    }
  });
});
