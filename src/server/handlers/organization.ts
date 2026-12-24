import "server-only";
import { T } from "../db";
import { ok, type ApiResponse, type OrganizationRow, type TenantCtx } from "../http";
import { sql } from "../sql";
import { Input } from "../validate";

function present(org: OrganizationRow, role: string) {
  return { slug: org.slug, name: org.name, status_page_title: org.status_page_title, status_page_public: org.status_page_public, role };
}

export async function show({ tenant }: TenantCtx): Promise<ApiResponse> {
  return ok(present(tenant.organization, tenant.role));
}

export async function update({ tenant, body }: TenantCtx): Promise<ApiResponse> {
  const input = new Input(body);
  const name = input.string("name", { min: 2, max: 120 });
  const title = input.nullableString("status_page_title", { max: 120 });
  const isPublic = input.bool("status_page_public");
  input.done();

  const current = tenant.organization;
  const [org] = await tenant.db.query<OrganizationRow>(sql`
    UPDATE ${T.organizations} SET
      name = ${name ?? current.name},
      status_page_title = ${title === undefined ? current.status_page_title : title},
      status_page_public = ${isPublic ?? current.status_page_public}
    WHERE id = ${tenant.db.org}
    RETURNING id, slug, name, status_page_title, status_page_public`);
  return ok(present(org, tenant.role));
}
