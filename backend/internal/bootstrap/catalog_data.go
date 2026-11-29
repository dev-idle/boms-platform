package bootstrap

import (
	domaincategory "github.com/boms/backend/internal/domain/category"
	domaindiscount "github.com/boms/backend/internal/domain/discount"
	domainproduct "github.com/boms/backend/internal/domain/product"
)

// Catalog seed data — development only. Prices are USD cents, matching the storefront formatter.
// Slugs are the identity used for idempotent re-runs, so they never change once shipped.

type seedCategory struct {
	Slug      string
	Name      string
	SortOrder int32
	IsActive  bool
	Station   domaincategory.Station
}

type seedProduct struct {
	Slug         string
	CategorySlug string
	Name         string
	Description  string
	PriceCents   int64
	IsActive     bool
	// LeadTimeMinutes is the notice a made-to-order product needs; zero for the rest.
	LeadTimeMinutes int32
	// Options make the product customizable: a customer picks one from each group.
	Options []seedOption
	// ImageURL is the product's photo.
	ImageURL string
}

type seedOption struct {
	Group           domainproduct.OptionGroup
	Label           string
	PriceDeltaCents int64
}

type seedComboItem struct {
	ProductSlug string
	Quantity    int32
}

// seedWindow places a combo relative to the seed run: live, not open yet, or already closed.
type seedWindow string

const (
	windowLive     seedWindow = "live"
	windowUpcoming seedWindow = "upcoming"
	windowClosed   seedWindow = "closed"
)

type seedCombo struct {
	Slug string
	Name string
	// DiscountPercent prices the bundle below the sum of its items (the house rule is 3-8%).
	DiscountPercent int64
	Window          seedWindow
	IsActive        bool
	ImageURL        string
	Items           []seedComboItem
}

var seedCategories = []seedCategory{
	// Cakes are baked to order in the kitchen; the rest is on the counter each morning.
	{Slug: "birthday-cakes", Name: "Birthday Cakes", SortOrder: 10, IsActive: true, Station: domaincategory.StationKitchen},
	{Slug: "sponge-and-slices", Name: "Sponge & Slices", SortOrder: 20, IsActive: true, Station: domaincategory.StationCounter},
	{Slug: "mini-pastries", Name: "Mini Pastries", SortOrder: 30, IsActive: true, Station: domaincategory.StationCounter},
	{Slug: "croissants", Name: "Croissants & Laminated", SortOrder: 40, IsActive: true, Station: domaincategory.StationCounter},
	{Slug: "cookies", Name: "Cookies", SortOrder: 50, IsActive: true, Station: domaincategory.StationCounter},
	{Slug: "cup-desserts", Name: "Cup Desserts", SortOrder: 60, IsActive: true, Station: domaincategory.StationCounter},
	{Slug: "seasonal", Name: "Seasonal", SortOrder: 70, IsActive: false, Station: domaincategory.StationKitchen},
}

// seedPhotos is where the bakery's Cloudinary account delivers the seed's photos from.
// Each photo, with its photographer and source, is listed in catalog_photos.md.
const seedPhotos = "https://res.cloudinary.com/de1puldi9/image/upload/"

var seedProducts = []seedProduct{
	// Birthday cakes, baked to order in the kitchen.
	{Slug: "bento-cake-two-servings", CategorySlug: "birthday-cakes", Name: "Bento Cake, Two Servings", Description: "A 10 cm cake in a takeaway box, piped to order with a short message. Ready in two hours.", PriceCents: 1200, IsActive: true, LeadTimeMinutes: 120, ImageURL: seedPhotos + "v1795958018/boms/products/udvwcnj0nfpoqpzzmyh8.jpg"},
	{Slug: "strawberry-shortcake-16", CategorySlug: "birthday-cakes", Name: "Strawberry Shortcake 16 cm", Description: "Vanilla sponge layered with lightly whipped cream and fresh strawberries. Serves four to six.", PriceCents: 2800, IsActive: true, LeadTimeMinutes: 1440, ImageURL: seedPhotos + "v1795958051/boms/products/xrcdqthaxq4huyasrrrw.jpg"},
	{Slug: "chocolate-fudge-cake-16", CategorySlug: "birthday-cakes", Name: "Chocolate Fudge Cake 16 cm", Description: "Dark chocolate sponge under a fudge ganache, crowned with chocolate pearls. Serves four to six.", PriceCents: 3000, IsActive: true, LeadTimeMinutes: 1440, ImageURL: seedPhotos + "v1795958029/boms/products/o4a7ap8n8neusjkulvzq.jpg"},
	{Slug: "custom-celebration-cake", CategorySlug: "birthday-cakes", Name: "Custom Celebration Cake", Description: "Choose the size, flavor, filling and decoration, and add a message. Share a photo for reference and we accept the cake within 24 hours of your payment, before we bake it.", PriceCents: 3000, IsActive: true, LeadTimeMinutes: 2880, ImageURL: seedPhotos + "v1795958033/boms/products/or8esqimly2zqv4nvlju.jpg", Options: []seedOption{
		{Group: domainproduct.OptionSize, Label: "16 cm, serves 4–6"},
		{Group: domainproduct.OptionSize, Label: "20 cm, serves 8–10", PriceDeltaCents: 1000},
		{Group: domainproduct.OptionSize, Label: "24 cm, serves 12–15", PriceDeltaCents: 2000},
		{Group: domainproduct.OptionFlavor, Label: "Vanilla bean and berries"},
		{Group: domainproduct.OptionFlavor, Label: "Dark chocolate fudge"},
		{Group: domainproduct.OptionFlavor, Label: "Ceremonial matcha", PriceDeltaCents: 200},
		{Group: domainproduct.OptionFilling, Label: "Fresh cream and strawberries"},
		{Group: domainproduct.OptionFilling, Label: "Salted caramel", PriceDeltaCents: 300},
		{Group: domainproduct.OptionFilling, Label: "Passion fruit curd", PriceDeltaCents: 300},
		{Group: domainproduct.OptionDecoration, Label: "Clean cream finish"},
		{Group: domainproduct.OptionDecoration, Label: "Fresh fruit crown", PriceDeltaCents: 400},
		{Group: domainproduct.OptionDecoration, Label: "Hand-piped flowers", PriceDeltaCents: 600},
	}},
	{Slug: "tiramisu-whole-cake-16", CategorySlug: "birthday-cakes", Name: "Tiramisu Whole Cake 16 cm", Description: "Espresso-soaked savoiardi under mascarpone cream, dusted at the counter. Serves four to six.", PriceCents: 3400, IsActive: true, LeadTimeMinutes: 1440, ImageURL: seedPhotos + "v1795958055/boms/products/q96ye3ppf8fwcgmdappc.jpg"},

	// Sponge and sliced cakes.
	{Slug: "sponge-roll-fresh-cream", CategorySlug: "sponge-and-slices", Name: "Sponge Roll with Fresh Cream", Description: "Rolled vanilla sponge with lightly whipped cream.", PriceCents: 1600, IsActive: true, ImageURL: seedPhotos + "v1795958049/boms/products/rvkzplcx7q5afasenuvg.jpg"},
	{Slug: "matcha-latte-slice", CategorySlug: "sponge-and-slices", Name: "Matcha Latte Slice", Description: "Ceremonial matcha sponge with milk cream between every layer.", PriceCents: 520, IsActive: true, ImageURL: seedPhotos + "v1795958038/boms/products/efmzu4ix8khqldorjzpl.jpg"},
	{Slug: "cheesecake-slice", CategorySlug: "sponge-and-slices", Name: "Cheesecake Slice", Description: "Baked cheesecake with a dark top and a soft centre, cut and boxed.", PriceCents: 540, IsActive: true, ImageURL: seedPhotos + "v1795958026/boms/products/mndfa8zrdbvfhgnjsvtq.jpg"},

	// Mini pastries.
	{Slug: "cream-puff", CategorySlug: "mini-pastries", Name: "Cream Puff", Description: "The house choux, filled to order with vanilla custard.", PriceCents: 300, IsActive: true, ImageURL: seedPhotos + "v1795958030/boms/products/mvy8nyigr397cg16so9w.jpg"},
	{Slug: "madeleine-box-of-six", CategorySlug: "mini-pastries", Name: "Madeleine, Box of Six", Description: "Brown butter madeleines with a lemon zest finish.", PriceCents: 900, IsActive: true, ImageURL: seedPhotos + "v1795958035/boms/products/qkmziq6taqq87qfudbub.jpg"},
	{Slug: "mini-egg-tart", CategorySlug: "mini-pastries", Name: "Mini Egg Tart", Description: "Flaky shell with a silky egg custard, two bites.", PriceCents: 250, IsActive: true, ImageURL: seedPhotos + "v1795958043/boms/products/ibp2xtktrorw2ybl1rip.jpg"},
	{Slug: "berry-tartlet", CategorySlug: "mini-pastries", Name: "Berry Tartlet", Description: "Sable shell, vanilla creme, seasonal berries.", PriceCents: 450, IsActive: true, ImageURL: seedPhotos + "v1795958021/boms/products/jabo4u9kleuhulyax5za.jpg"},

	// Croissants and laminated doughs.
	{Slug: "butter-croissant", CategorySlug: "croissants", Name: "Butter Croissant", Description: "Three days of lamination with French butter.", PriceCents: 380, IsActive: true, ImageURL: seedPhotos + "v1795958024/boms/products/qnelxviknhvubhkbb14s.jpg"},
	{Slug: "almond-croissant", CategorySlug: "croissants", Name: "Almond Croissant", Description: "Yesterday croissant soaked in syrup and filled with frangipane.", PriceCents: 450, IsActive: true, ImageURL: seedPhotos + "v1795958017/boms/products/mco4mjbias6anenzjkdj.jpg"},
	{Slug: "berry-cheese-danish", CategorySlug: "croissants", Name: "Berry Cheese Danish", Description: "Laminated round with cream cheese and a berry centre.", PriceCents: 420, IsActive: true, ImageURL: seedPhotos + "v1795958020/boms/products/repopunfjtx1yjkj1rjv.jpg"},

	// Cookies.
	{Slug: "chocolate-chip-cookie", CategorySlug: "cookies", Name: "Chocolate Chip Cookie", Description: "Thick bakery-style cookie with dark chocolate chunks and flaky salt.", PriceCents: 320, IsActive: true, ImageURL: seedPhotos + "v1795958027/boms/products/vyhueypcjrdwfe9ycrh1.jpg"},
	{Slug: "butter-cookie-tin", CategorySlug: "cookies", Name: "Butter Cookie Tin", Description: "Assorted butter cookies in a keepsake tin. A gifting staple.", PriceCents: 1400, IsActive: true, ImageURL: seedPhotos + "v1795958023/boms/products/mbceb1h1ohdfc3zg06vv.jpg"},

	// Cup desserts.
	{Slug: "tiramisu-cup", CategorySlug: "cup-desserts", Name: "Tiramisu Cup", Description: "The house tiramisu layered in a cup and dusted with cocoa.", PriceCents: 480, IsActive: true, ImageURL: seedPhotos + "v1795958053/boms/products/rc6qg2zlxaoopyc6fvln.jpg"},
	{Slug: "mango-mousse-cup", CategorySlug: "cup-desserts", Name: "Mango Mousse Cup", Description: "Mango mousse over a sponge base with fresh mango cubes.", PriceCents: 450, IsActive: true, ImageURL: seedPhotos + "v1795958036/boms/products/rbsllyer2qpa6bclijsw.jpg"},
	{Slug: "creme-caramel-cup", CategorySlug: "cup-desserts", Name: "Creme Caramel Cup", Description: "Steamed custard under a dark caramel, served cold.", PriceCents: 380, IsActive: true, ImageURL: seedPhotos + "v1795958032/boms/products/mtkru6rhotlik13cvatf.jpg"},
}

// A combo shows the photo of the item that leads it.
var seedCombos = []seedCombo{
	{
		Slug: "bento-birthday-set", Name: "Bento Birthday Set", DiscountPercent: 6, Window: windowLive, IsActive: true,
		ImageURL: seedPhotos + "v1795958018/boms/products/udvwcnj0nfpoqpzzmyh8.jpg",
		Items: []seedComboItem{
			{ProductSlug: "bento-cake-two-servings", Quantity: 1},
			{ProductSlug: "cream-puff", Quantity: 4},
			{ProductSlug: "tiramisu-cup", Quantity: 1},
		},
	},
	{
		Slug: "morning-pastry-box", Name: "Morning Pastry Box", DiscountPercent: 5, Window: windowLive, IsActive: true,
		ImageURL: seedPhotos + "v1795958024/boms/products/qnelxviknhvubhkbb14s.jpg",
		Items: []seedComboItem{
			{ProductSlug: "butter-croissant", Quantity: 2},
			{ProductSlug: "almond-croissant", Quantity: 1},
			{ProductSlug: "madeleine-box-of-six", Quantity: 1},
		},
	},
	{
		Slug: "slice-and-cookie-set", Name: "Slice and Cookie Set", DiscountPercent: 7, Window: windowUpcoming, IsActive: true,
		ImageURL: seedPhotos + "v1795958038/boms/products/efmzu4ix8khqldorjzpl.jpg",
		Items: []seedComboItem{
			{ProductSlug: "matcha-latte-slice", Quantity: 1},
			{ProductSlug: "cheesecake-slice", Quantity: 1},
			{ProductSlug: "chocolate-chip-cookie", Quantity: 2},
		},
	},
	{
		Slug: "afternoon-tea-for-two", Name: "Afternoon Tea for Two", DiscountPercent: 4, Window: windowClosed, IsActive: true,
		ImageURL: seedPhotos + "v1795958021/boms/products/jabo4u9kleuhulyax5za.jpg",
		Items: []seedComboItem{
			{ProductSlug: "berry-tartlet", Quantity: 2},
			{ProductSlug: "mini-egg-tart", Quantity: 2},
			{ProductSlug: "mango-mousse-cup", Quantity: 2},
		},
	},
	{
		Slug: "family-weekend-box", Name: "Family Weekend Box", DiscountPercent: 8, Window: windowLive, IsActive: false,
		ImageURL: seedPhotos + "v1795958049/boms/products/rvkzplcx7q5afasenuvg.jpg",
		Items: []seedComboItem{
			{ProductSlug: "sponge-roll-fresh-cream", Quantity: 1},
			{ProductSlug: "butter-croissant", Quantity: 4},
			{ProductSlug: "chocolate-chip-cookie", Quantity: 2},
		},
	},
}

type seedDiscountCode struct {
	Code             string
	DiscountType     domaindiscount.Type
	Value            int64
	MinOrderCents    *int64
	MaxUses          *int32
	MaxDiscountCents *int64
	UsedCount        int32
	Window           seedWindow
	IsActive         bool
}

func cents(value int64) *int64 { return &value }

func uses(value int32) *int32 { return &value }

var seedDiscountCodes = []seedDiscountCode{
	// Percent off with a cap, the everyday welcome offer.
	{Code: "WELCOME10", DiscountType: domaindiscount.TypePercent, Value: 10, MinOrderCents: cents(2000), MaxDiscountCents: cents(500), Window: windowLive, IsActive: true},
	// Flat amount on a larger basket.
	{Code: "CHOUX5", DiscountType: domaindiscount.TypeFixedCents, Value: 500, MinOrderCents: cents(3000), Window: windowLive, IsActive: true},
	// Capped percent that is nearly out of uses, so the manager list shows a used counter.
	{Code: "BIRTHDAY15", DiscountType: domaindiscount.TypePercent, Value: 15, MinOrderCents: cents(5000), MaxUses: uses(10), MaxDiscountCents: cents(1200), UsedCount: 8, Window: windowLive, IsActive: true},
	// Opens next week.
	{Code: "EARLYBIRD8", DiscountType: domaindiscount.TypePercent, Value: 8, MinOrderCents: cents(1500), MaxDiscountCents: cents(400), Window: windowUpcoming, IsActive: true},
	// Already expired.
	{Code: "SUMMER20", DiscountType: domaindiscount.TypePercent, Value: 20, MinOrderCents: cents(4000), MaxDiscountCents: cents(1000), Window: windowClosed, IsActive: true},
	// In date but switched off by the manager.
	{Code: "STAFFTREAT", DiscountType: domaindiscount.TypeFixedCents, Value: 1000, MinOrderCents: cents(6000), Window: windowLive, IsActive: false},
}
