-- name: CreateProduct :one
INSERT INTO products (category_id, name, slug, description, price_cents, is_active, lead_time_minutes, is_customizable)
VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
RETURNING id, category_id, name, slug, description, price_cents, is_active, created_at, updated_at, deleted_at, lead_time_minutes, is_customizable, sold_out_on;

-- name: GetProductByID :one
SELECT id, category_id, name, slug, description, price_cents, is_active, created_at, updated_at, deleted_at, lead_time_minutes, is_customizable, sold_out_on
FROM products
WHERE id = $1
  AND deleted_at IS NULL;

-- name: ManagerGetProductByID :one
SELECT
    p.id,
    p.category_id,
    p.name,
    p.slug,
    p.description,
    p.price_cents,
    p.is_active,
    p.created_at,
    p.updated_at,
    p.deleted_at,
    p.lead_time_minutes,
    p.is_customizable,
    c.name AS category_name
FROM products p
INNER JOIN categories c ON c.id = p.category_id AND c.deleted_at IS NULL
WHERE p.id = $1
  AND p.deleted_at IS NULL;

-- name: UpdateProduct :one
UPDATE products
SET category_id  = $2,
    name         = $3,
    slug         = $4,
    description  = $5,
    price_cents  = $6,
    is_active    = $7,
    lead_time_minutes = $8,
    is_customizable = $9,
    updated_at   = now()
WHERE id = $1
  AND deleted_at IS NULL
RETURNING id, category_id, name, slug, description, price_cents, is_active, created_at, updated_at, deleted_at, lead_time_minutes, is_customizable, sold_out_on;

-- name: SoftDeleteProduct :execrows
UPDATE products
SET deleted_at = now(),
    updated_at = now()
WHERE id = $1
  AND deleted_at IS NULL;

-- name: ManagerListProducts :many
SELECT
    page.id,
    page.category_id,
    page.name,
    page.slug,
    page.description,
    page.price_cents,
    page.is_active,
    page.created_at,
    page.updated_at,
    page.deleted_at,
    page.lead_time_minutes,
    page.is_customizable,
    page.category_name,
    COALESCE(img.urls, ARRAY[]::text[])::text[] AS image_urls
FROM (
    SELECT
        p.id,
        p.category_id,
        p.name,
        p.slug,
        p.description,
        p.price_cents,
        p.is_active,
        p.created_at,
        p.updated_at,
        p.deleted_at,
        p.lead_time_minutes,
        p.is_customizable,
        c.name AS category_name
    FROM products p
    INNER JOIN categories c ON c.id = p.category_id AND c.deleted_at IS NULL
    WHERE p.deleted_at IS NULL
      AND (
        sqlc.narg('category_id')::uuid IS NULL
        OR p.category_id = sqlc.narg('category_id')::uuid
      )
      AND (
        sqlc.narg('search')::text IS NULL
        OR p.name ILIKE '%' || sqlc.narg('search')::text || '%'
        OR p.slug ILIKE '%' || sqlc.narg('search')::text || '%'
      )
    ORDER BY p.name ASC
    LIMIT $1 OFFSET $2
) page
LEFT JOIN LATERAL (
    SELECT array_agg(pi.image_url ORDER BY pi.sort_order) AS urls
    FROM product_images pi
    WHERE pi.product_id = page.id
) img ON true
ORDER BY page.name ASC;

-- name: ManagerListProductsCount :one
SELECT count(*)::bigint AS count
FROM products p
WHERE p.deleted_at IS NULL
  AND (
    sqlc.narg('category_id')::uuid IS NULL
    OR p.category_id = sqlc.narg('category_id')::uuid
  )
  AND (
    sqlc.narg('search')::text IS NULL
    OR p.name ILIKE '%' || sqlc.narg('search')::text || '%'
    OR p.slug ILIKE '%' || sqlc.narg('search')::text || '%'
  );

-- name: CatalogListProducts :many
SELECT
    page.id,
    page.category_id,
    page.name,
    page.slug,
    page.description,
    page.price_cents,
    page.is_customizable,
    page.sold_out_on,
    page.category_name,
    page.category_slug,
    COALESCE(img.urls, ARRAY[]::text[])::text[] AS image_urls
-- The page is cut first and the gallery gathered after: fetching images
-- separately costs a second round trip, and aggregating before LIMIT would run
-- once per row the filter matches rather than once per row shown.
FROM (
    SELECT
        p.id,
        p.category_id,
        p.name,
        p.slug,
        p.description,
        p.price_cents,
        p.is_customizable,
        p.sold_out_on,
        c.name AS category_name,
        c.slug AS category_slug,
        c.sort_order AS category_sort_order
    FROM products p
    INNER JOIN categories c ON c.id = p.category_id AND c.deleted_at IS NULL AND c.is_active = true
    WHERE p.deleted_at IS NULL
      AND p.is_active = true
      AND (
        sqlc.narg('category_id')::uuid IS NULL
        OR p.category_id = sqlc.narg('category_id')::uuid
      )
      -- Every word of the search has to appear, in any order: "custom cake"
      -- finds "Custom Celebration Cake".
      AND (
        sqlc.narg('search')::text IS NULL
        OR (p.name || ' ' || p.slug) ILIKE ALL (
          SELECT '%' || word || '%'
          FROM regexp_split_to_table(sqlc.narg('search')::text, '\s+') AS word
        )
      )
    ORDER BY c.sort_order ASC, p.name ASC
    LIMIT $1 OFFSET $2
) page
LEFT JOIN LATERAL (
    SELECT array_agg(pi.image_url ORDER BY pi.sort_order) AS urls
    FROM product_images pi
    WHERE pi.product_id = page.id
) img ON true
ORDER BY page.category_sort_order ASC, page.name ASC;

-- name: CatalogListProductsCount :one
SELECT count(*)::bigint AS count
FROM products p
INNER JOIN categories c ON c.id = p.category_id AND c.deleted_at IS NULL AND c.is_active = true
WHERE p.deleted_at IS NULL
  AND p.is_active = true
  AND (
    sqlc.narg('category_id')::uuid IS NULL
    OR p.category_id = sqlc.narg('category_id')::uuid
  )
  AND (
    sqlc.narg('search')::text IS NULL
    OR (p.name || ' ' || p.slug) ILIKE ALL (
      SELECT '%' || word || '%'
      FROM regexp_split_to_table(sqlc.narg('search')::text, '\s+') AS word
    )
  );

-- name: CatalogGetProductsByIDs :many
-- The cart's products, each with its gallery for the line's photo.
SELECT
    p.id,
    p.category_id,
    p.name,
    p.slug,
    p.description,
    p.price_cents,
    p.is_customizable,
    p.sold_out_on,
    c.name AS category_name,
    c.slug AS category_slug,
    COALESCE(img.urls, ARRAY[]::text[])::text[] AS image_urls
FROM products p
INNER JOIN categories c ON c.id = p.category_id AND c.deleted_at IS NULL AND c.is_active = true
LEFT JOIN LATERAL (
    SELECT array_agg(pi.image_url ORDER BY pi.sort_order) AS urls
    FROM product_images pi
    WHERE pi.product_id = p.id
) img ON true
WHERE p.id = ANY(sqlc.arg('product_ids')::uuid[])
  AND p.deleted_at IS NULL
  AND p.is_active = true;

-- name: CatalogGetProductByID :one
SELECT
    p.id,
    p.category_id,
    p.name,
    p.slug,
    p.description,
    p.price_cents,
    p.is_customizable,
    p.sold_out_on,
    c.name AS category_name,
    c.slug AS category_slug
FROM products p
INNER JOIN categories c ON c.id = p.category_id AND c.deleted_at IS NULL AND c.is_active = true
WHERE p.id = $1
  AND p.deleted_at IS NULL
  AND p.is_active = true;

-- name: GetFulfillmentOf :one
-- What these products and combos ask of the bakery, combos counted by what
-- they hold: whether any comes from the kitchen, the longest notice any needs,
-- and whether one ran out today (a mark is only ever made for the day it is
-- made on, so no other day is ever sold out ahead).
WITH line_products AS (
  SELECT unnest(sqlc.arg('product_ids')::uuid[]) AS product_id
  UNION
  SELECT ci.product_id
  FROM combo_items ci
  WHERE ci.combo_id = ANY(sqlc.arg('combo_ids')::uuid[])
)
SELECT
  COALESCE(bool_or(c.station = 'kitchen'::station), false)::bool AS has_kitchen_items,
  COALESCE(max(p.lead_time_minutes), 0)::int AS lead_minutes,
  COALESCE(bool_or(p.sold_out_on = sqlc.arg('today')::date), false)::bool AS sold_out_today
FROM line_products lp
INNER JOIN products p ON p.id = lp.product_id AND p.deleted_at IS NULL
INNER JOIN categories c ON c.id = p.category_id AND c.deleted_at IS NULL;

-- name: StaffListProducts :many
-- What the counter can mark sold out, by category and name, with the day
-- each last ran out; sold_out_on narrows the page to those out that day.
SELECT
  p.id,
  p.name,
  c.name AS category_name,
  c.station,
  p.sold_out_on
FROM products p
INNER JOIN categories c ON c.id = p.category_id AND c.deleted_at IS NULL
WHERE p.deleted_at IS NULL
  AND p.is_active = true
  AND (
    sqlc.narg('sold_out_on')::date IS NULL
    OR p.sold_out_on = sqlc.narg('sold_out_on')::date
  )
  -- Found by the product's or its category's name.
  AND (
    sqlc.arg('search')::text = ''
    OR p.name ILIKE '%' || sqlc.arg('search') || '%'
    OR c.name ILIKE '%' || sqlc.arg('search') || '%'
  )
ORDER BY c.sort_order ASC, p.name ASC, p.id ASC
LIMIT sqlc.arg('limit') OFFSET sqlc.arg('offset');

-- name: StaffListProductsCount :one
SELECT count(*)::bigint AS count
FROM products p
INNER JOIN categories c ON c.id = p.category_id AND c.deleted_at IS NULL
WHERE p.deleted_at IS NULL
  AND p.is_active = true
  AND (
    sqlc.narg('sold_out_on')::date IS NULL
    OR p.sold_out_on = sqlc.narg('sold_out_on')::date
  )
  -- Found by the product's or its category's name.
  AND (
    sqlc.arg('search')::text = ''
    OR p.name ILIKE '%' || sqlc.arg('search') || '%'
    OR c.name ILIKE '%' || sqlc.arg('search') || '%'
  );

-- name: SetProductSoldOut :one
-- Marks a product sold out on a bakery day, or back with NULL.
UPDATE products p
SET sold_out_on = sqlc.narg('sold_out_on'),
    updated_at  = now()
FROM categories c
WHERE p.id = sqlc.arg('id')
  AND p.deleted_at IS NULL
  AND p.is_active = true
  AND c.id = p.category_id
  AND c.deleted_at IS NULL
RETURNING p.id, p.name, c.name AS category_name, c.station, p.sold_out_on;
