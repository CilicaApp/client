-- A category's custom colour (Sidebar › right-click a category › Colour › Custom): `#rrggbb` in
-- lowercase. Set in place of `color_index`, never beside it. NULL, the default, has none.
ALTER TABLE categories ADD COLUMN color_hex TEXT;
