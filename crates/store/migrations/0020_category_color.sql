-- A category's colour (Sidebar › right-click a category): 1..=8, one of the `speaker-N` tokens.
-- NULL, the default, has none.
ALTER TABLE categories ADD COLUMN color_index INTEGER;
