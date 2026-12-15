/**
 * Curated Bahrain / GCC Coldstore & Mini-Mart Starter SKU Pack.
 * Used by POST /control/stores/:id/seed-catalog to bootstrap new Plan 1-3 stores
 * in seconds with authentic regional barcodes, Arabic names, and BHD pricing.
 */
export interface CatalogSeedItem {
  barcode: string;
  name: string;
  name_ar: string;
  category: string;
  purchasePrice: number;
  sellingPrice: number;
  vatRate: number;
  minThreshold: number;
  maxThreshold: number;
  isWeighedItem?: boolean;
  pluCode?: string;
}

export const GCC_STARTER_CATALOG_BH: CatalogSeedItem[] = [
  // Water & Hydration
  { barcode: '6084000010012', name: 'Al Manhal Water 500ml', name_ar: 'مياه المنهل 500 مل', category: 'BEVERAGES', purchasePrice: 0.055, sellingPrice: 0.100, vatRate: 10.0, minThreshold: 48, maxThreshold: 240 },
  { barcode: '6084000010029', name: 'Al Manhal Water 1.5L', name_ar: 'مياه المنهل 1.5 لتر', category: 'BEVERAGES', purchasePrice: 0.110, sellingPrice: 0.200, vatRate: 10.0, minThreshold: 24, maxThreshold: 120 },
  { barcode: '6084000010036', name: 'Al Manhal Water Carton (24x330ml)', name_ar: 'كرتون مياه المنهل 330 مل', category: 'BEVERAGES', purchasePrice: 0.950, sellingPrice: 1.400, vatRate: 10.0, minThreshold: 10, maxThreshold: 60 },
  { barcode: '6281007040018', name: 'Aquafina Water 500ml', name_ar: 'أكوافينا 500 مل', category: 'BEVERAGES', purchasePrice: 0.065, sellingPrice: 0.100, vatRate: 10.0, minThreshold: 48, maxThreshold: 240 },
  { barcode: '6281007040025', name: 'Aquafina Water 1.5L', name_ar: 'أكوافينا 1.5 لتر', category: 'BEVERAGES', purchasePrice: 0.130, sellingPrice: 0.200, vatRate: 10.0, minThreshold: 24, maxThreshold: 120 },
  { barcode: '6291003020014', name: 'Masafi Pure Water 500ml', name_ar: 'مياه مسافي 500 مل', category: 'BEVERAGES', purchasePrice: 0.075, sellingPrice: 0.150, vatRate: 10.0, minThreshold: 24, maxThreshold: 120 },
  { barcode: '6291003020021', name: 'Mai Dubai Water 500ml', name_ar: 'مياه ماي دبي 500 مل', category: 'BEVERAGES', purchasePrice: 0.060, sellingPrice: 0.100, vatRate: 10.0, minThreshold: 24, maxThreshold: 144 },

  // Soft Drinks & Energy
  { barcode: '6281007010011', name: 'Pepsi Cola Can 330ml', name_ar: 'بيبسي علبة 330 مل', category: 'BEVERAGES', purchasePrice: 0.185, sellingPrice: 0.250, vatRate: 10.0, minThreshold: 24, maxThreshold: 144 },
  { barcode: '6281007010028', name: 'Pepsi Cola 2.25L Bottle', name_ar: 'بيبسي 2.25 لتر', category: 'BEVERAGES', purchasePrice: 0.650, sellingPrice: 0.850, vatRate: 10.0, minThreshold: 12, maxThreshold: 60 },
  { barcode: '6281007020010', name: 'Mountain Dew Can 330ml', name_ar: 'ماونتن ديو 330 مل', category: 'BEVERAGES', purchasePrice: 0.185, sellingPrice: 0.250, vatRate: 10.0, minThreshold: 24, maxThreshold: 120 },
  { barcode: '6281007030019', name: '7Up Can 330ml', name_ar: 'سفن أب 330 مل', category: 'BEVERAGES', purchasePrice: 0.185, sellingPrice: 0.250, vatRate: 10.0, minThreshold: 24, maxThreshold: 120 },
  { barcode: '6281007050017', name: 'Mirinda Orange Can 330ml', name_ar: 'ميرندا برتقال 330 مل', category: 'BEVERAGES', purchasePrice: 0.185, sellingPrice: 0.250, vatRate: 10.0, minThreshold: 24, maxThreshold: 96 },
  { barcode: '5449000000996', name: 'Coca-Cola Can 330ml', name_ar: 'كوكاكولا 330 مل', category: 'BEVERAGES', purchasePrice: 0.185, sellingPrice: 0.250, vatRate: 10.0, minThreshold: 24, maxThreshold: 120 },
  { barcode: '5449000011527', name: 'Sprite Can 330ml', name_ar: 'سبرايت 330 مل', category: 'BEVERAGES', purchasePrice: 0.185, sellingPrice: 0.250, vatRate: 10.0, minThreshold: 24, maxThreshold: 96 },
  { barcode: '9002490100070', name: 'Red Bull Energy Drink 250ml', name_ar: 'ريد بول 250 مل', category: 'BEVERAGES', purchasePrice: 0.720, sellingPrice: 1.000, vatRate: 10.0, minThreshold: 24, maxThreshold: 96 },
  { barcode: '6281034001013', name: 'Barbican Malt Lemon 330ml', name_ar: 'باربيكان ليمون 330 مل', category: 'BEVERAGES', purchasePrice: 0.290, sellingPrice: 0.400, vatRate: 10.0, minThreshold: 12, maxThreshold: 60 },
  { barcode: '6281034001020', name: 'Barbican Malt Strawberry 330ml', name_ar: 'باربيكان فراولة 330 مل', category: 'BEVERAGES', purchasePrice: 0.290, sellingPrice: 0.400, vatRate: 10.0, minThreshold: 12, maxThreshold: 60 },

  // Dairy, Laban & Juices (Almarai / Awal / Nada)
  { barcode: '6281007001019', name: 'Almarai Fresh Milk Full Fat 1L', name_ar: 'حليب المراعي طازج كامل الدسم 1 لتر', category: 'DAIRY', purchasePrice: 0.540, sellingPrice: 0.650, vatRate: 0.0, minThreshold: 12, maxThreshold: 60 },
  { barcode: '6281007001026', name: 'Almarai Fresh Milk Low Fat 1L', name_ar: 'حليب المراعي قليل الدسم 1 لتر', category: 'DAIRY', purchasePrice: 0.540, sellingPrice: 0.650, vatRate: 0.0, minThreshold: 10, maxThreshold: 48 },
  { barcode: '6281007002016', name: 'Almarai Fresh Laban 1L', name_ar: 'لبن المراعي طازج 1 لتر', category: 'DAIRY', purchasePrice: 0.490, sellingPrice: 0.600, vatRate: 0.0, minThreshold: 12, maxThreshold: 60 },
  { barcode: '6281007002023', name: 'Almarai Fresh Laban 360ml', name_ar: 'لبن المراعي 360 مل', category: 'DAIRY', purchasePrice: 0.210, sellingPrice: 0.300, vatRate: 0.0, minThreshold: 18, maxThreshold: 72 },
  { barcode: '6281007003013', name: 'Almarai Fresh Yogurt 170g', name_ar: 'زبادي المراعي 170 جم', category: 'DAIRY', purchasePrice: 0.140, sellingPrice: 0.200, vatRate: 0.0, minThreshold: 18, maxThreshold: 72 },
  { barcode: '6281007004010', name: 'Almarai Triangle Cheese 8pcs', name_ar: 'جبنة مثلثات المراعي 8 قطع', category: 'DAIRY', purchasePrice: 0.410, sellingPrice: 0.550, vatRate: 0.0, minThreshold: 10, maxThreshold: 48 },
  { barcode: '6281007005017', name: 'Almarai Cream Cheese Jar 500g', name_ar: 'جبنة كريم المراعي 500 جم', category: 'DAIRY', purchasePrice: 1.450, sellingPrice: 1.850, vatRate: 0.0, minThreshold: 6, maxThreshold: 30 },
  { barcode: '6084000020011', name: 'Awal Bahrain Fresh Milk 1L', name_ar: 'حليب أوال البحرين 1 لتر', category: 'DAIRY', purchasePrice: 0.480, sellingPrice: 0.600, vatRate: 0.0, minThreshold: 10, maxThreshold: 48 },
  { barcode: '6084000020028', name: 'Awal Mango Juice 250ml', name_ar: 'عصير أوال مانجو 250 مل', category: 'BEVERAGES', purchasePrice: 0.120, sellingPrice: 0.200, vatRate: 10.0, minThreshold: 24, maxThreshold: 96 },
  { barcode: '6281007006014', name: 'Almarai Orange Juice 1.4L', name_ar: 'عصير برتقال المراعي 1.4 لتر', category: 'BEVERAGES', purchasePrice: 0.920, sellingPrice: 1.200, vatRate: 10.0, minThreshold: 6, maxThreshold: 30 },
  { barcode: '6281007006021', name: 'Almarai Mango Juice 200ml', name_ar: 'عصير مانجو المراعي 200 مل', category: 'BEVERAGES', purchasePrice: 0.140, sellingPrice: 0.200, vatRate: 10.0, minThreshold: 24, maxThreshold: 96 },
  { barcode: '6281007007011', name: 'Almarai Butter Unsalted 200g', name_ar: 'زبدة المراعي 200 جم', category: 'DAIRY', purchasePrice: 0.980, sellingPrice: 1.250, vatRate: 0.0, minThreshold: 8, maxThreshold: 36 },
  { barcode: '6281031001016', name: 'Puck Cream Cheese 500g', name_ar: 'جبنة بوك 500 جم', category: 'DAIRY', purchasePrice: 1.650, sellingPrice: 2.100, vatRate: 0.0, minThreshold: 6, maxThreshold: 24 },
  { barcode: '6084000030010', name: 'Bahrain Farm Fresh Eggs (30 Tray)', name_ar: 'بيض طازج طبق 30 حبة', category: 'DAIRY', purchasePrice: 1.450, sellingPrice: 1.850, vatRate: 0.0, minThreshold: 8, maxThreshold: 40 },

  // Bakery & Bread
  { barcode: '6084000040019', name: 'Delmon White Sliced Bread (Large)', name_ar: 'خبز دلمون أبيض شرائح كبير', category: 'BAKERY', purchasePrice: 0.240, sellingPrice: 0.350, vatRate: 0.0, minThreshold: 10, maxThreshold: 50 },
  { barcode: '6084000040026', name: 'Delmon Arabic Khubz Pack (5pcs)', name_ar: 'خبز عربي دلمون 5 قطع', category: 'BAKERY', purchasePrice: 0.080, sellingPrice: 0.100, vatRate: 0.0, minThreshold: 20, maxThreshold: 80 },
  { barcode: '6084000040033', name: 'Delmon Samoon Burger Buns (6pcs)', name_ar: 'صمون برجر دلمون 6 قطع', category: 'BAKERY', purchasePrice: 0.220, sellingPrice: 0.300, vatRate: 0.0, minThreshold: 8, maxThreshold: 36 },
  { barcode: '6281018001015', name: '7Days Croissant Chocolate 60g', name_ar: 'كرواسان سفن دايز شوكولاتة 60 جم', category: 'BAKERY', purchasePrice: 0.140, sellingPrice: 0.200, vatRate: 10.0, minThreshold: 15, maxThreshold: 72 },

  // Tea, Coffee & Hot Drinks
  { barcode: '6281006001012', name: 'Lipton Yellow Label Tea Bags (100s)', name_ar: 'شاي ليبتون العلامة الصفراء 100 كيس', category: 'GROCERY', purchasePrice: 1.450, sellingPrice: 1.850, vatRate: 10.0, minThreshold: 6, maxThreshold: 36 },
  { barcode: '6291003050011', name: 'Red Label Loose Tea 400g', name_ar: 'شاي ريد ليبل فرط 400 جم', category: 'GROCERY', purchasePrice: 1.150, sellingPrice: 1.500, vatRate: 10.0, minThreshold: 8, maxThreshold: 36 },
  { barcode: '7613035012011', name: 'Nescafe Classic Jar 100g', name_ar: 'نسكافيه كلاسيك 100 جم', category: 'GROCERY', purchasePrice: 1.850, sellingPrice: 2.350, vatRate: 10.0, minThreshold: 6, maxThreshold: 24 },
  { barcode: '7613035012028', name: 'Nescafe 3-in-1 Sachet (20g)', name_ar: 'نسكافيه 3 في 1 ظرف', category: 'GROCERY', purchasePrice: 0.080, sellingPrice: 0.150, vatRate: 10.0, minThreshold: 30, maxThreshold: 150 },
  { barcode: '6281006002019', name: 'Rainbow Evaporated Milk 170g', name_ar: 'حليب أبوقوس مبخر 170 جم', category: 'GROCERY', purchasePrice: 0.240, sellingPrice: 0.350, vatRate: 0.0, minThreshold: 24, maxThreshold: 120 },
  { barcode: '6281006002026', name: 'Nido Milk Powder Tin 900g', name_ar: 'حليب نيدو مجفف 900 جم', category: 'GROCERY', purchasePrice: 3.650, sellingPrice: 4.400, vatRate: 0.0, minThreshold: 4, maxThreshold: 20 },

  // Snacks, Chips & Chocolate
  { barcode: '6281007060016', name: 'Lays Salted Chips 44g', name_ar: 'شيبس ليز مملح 44 جم', category: 'SNACKS', purchasePrice: 0.145, sellingPrice: 0.200, vatRate: 10.0, minThreshold: 24, maxThreshold: 120 },
  { barcode: '6281007060023', name: 'Lays Salt & Vinegar 44g', name_ar: 'شيبس ليز ملح وخل 44 جم', category: 'SNACKS', purchasePrice: 0.145, sellingPrice: 0.200, vatRate: 10.0, minThreshold: 24, maxThreshold: 120 },
  { barcode: '6281007060030', name: 'Cheetos Flamin Hot 50g', name_ar: 'شيتوس حار نار 50 جم', category: 'SNACKS', purchasePrice: 0.145, sellingPrice: 0.200, vatRate: 10.0, minThreshold: 24, maxThreshold: 120 },
  { barcode: '6281007060047', name: 'Doritos Nacho Cheese 44g', name_ar: 'دوريتوس جبنة ناتشو 44 جم', category: 'SNACKS', purchasePrice: 0.145, sellingPrice: 0.200, vatRate: 10.0, minThreshold: 24, maxThreshold: 120 },
  { barcode: '6084000050018', name: 'Oman Chips 15g', name_ar: 'بطاطس عمان 15 جم', category: 'SNACKS', purchasePrice: 0.065, sellingPrice: 0.100, vatRate: 10.0, minThreshold: 30, maxThreshold: 150 },
  { barcode: '5000159461122', name: 'Snickers Chocolate Bar 50g', name_ar: 'شوكولاتة سنيكرز 50 جم', category: 'SNACKS', purchasePrice: 0.210, sellingPrice: 0.300, vatRate: 10.0, minThreshold: 24, maxThreshold: 120 },
  { barcode: '5000159459228', name: 'Galaxy Smooth Milk 36g', name_ar: 'شوكولاتة جالكسي 36 جم', category: 'SNACKS', purchasePrice: 0.210, sellingPrice: 0.300, vatRate: 10.0, minThreshold: 24, maxThreshold: 120 },
  { barcode: '5000159407236', name: 'Twix Caramel Bar 50g', name_ar: 'تويكس 50 جم', category: 'SNACKS', purchasePrice: 0.210, sellingPrice: 0.300, vatRate: 10.0, minThreshold: 20, maxThreshold: 96 },
  { barcode: '7613034626844', name: 'KitKat 4 Finger 41.5g', name_ar: 'كيت كات 4 أصابع', category: 'SNACKS', purchasePrice: 0.210, sellingPrice: 0.300, vatRate: 10.0, minThreshold: 24, maxThreshold: 96 },
  { barcode: '7622210449283', name: 'Oreo Original Cookies 38g', name_ar: 'بسكويت أوريو 38 جم', category: 'SNACKS', purchasePrice: 0.140, sellingPrice: 0.200, vatRate: 10.0, minThreshold: 24, maxThreshold: 96 },
  { barcode: '6281022001014', name: 'Ulker Tea Biscuit 80g', name_ar: 'بسكويت شاي أولكر 80 جم', category: 'SNACKS', purchasePrice: 0.110, sellingPrice: 0.150, vatRate: 10.0, minThreshold: 24, maxThreshold: 96 },

  // Pantry Staples (Rice, Flour, Oil, Sugar, Noodles)
  { barcode: '8901058001013', name: 'India Gate Basmati Rice 5kg', name_ar: 'أرز بسمتي إنديا جيت 5 كجم', category: 'STAPLES', purchasePrice: 4.100, sellingPrice: 4.950, vatRate: 0.0, minThreshold: 6, maxThreshold: 30 },
  { barcode: '6281011001012', name: 'Al Baker Chakki Atta Flour 5kg', name_ar: 'طحين أسمر الباكر 5 كجم', category: 'STAPLES', purchasePrice: 1.950, sellingPrice: 2.500, vatRate: 0.0, minThreshold: 6, maxThreshold: 30 },
  { barcode: '6281012001011', name: 'Noor Sunflower Oil 1.5L', name_ar: 'زيت دوار الشمس نور 1.5 لتر', category: 'STAPLES', purchasePrice: 1.350, sellingPrice: 1.750, vatRate: 0.0, minThreshold: 8, maxThreshold: 40 },
  { barcode: '6281012002018', name: 'Afia Corn Oil 1.5L', name_ar: 'زيت ذرة عافية 1.5 لتر', category: 'STAPLES', purchasePrice: 1.550, sellingPrice: 1.950, vatRate: 0.0, minThreshold: 8, maxThreshold: 36 },
  { barcode: '6084000060017', name: 'White Fine Sugar 2kg', name_ar: 'سكر أبيض ناعم 2 كجم', category: 'STAPLES', purchasePrice: 0.680, sellingPrice: 0.900, vatRate: 0.0, minThreshold: 10, maxThreshold: 50 },
  { barcode: '6084000060024', name: 'Iodized Table Salt 700g', name_ar: 'ملح طعام يودي 700 جم', category: 'STAPLES', purchasePrice: 0.140, sellingPrice: 0.250, vatRate: 0.0, minThreshold: 12, maxThreshold: 48 },
  { barcode: '6281013001010', name: 'Indomie Chicken Noodles 75g', name_ar: 'إندومي شعيرية دجاج 75 جم', category: 'STAPLES', purchasePrice: 0.135, sellingPrice: 0.200, vatRate: 10.0, minThreshold: 40, maxThreshold: 200 },
  { barcode: '6281013001027', name: 'Indomie Vegetable Noodles 75g', name_ar: 'إندومي خضار 75 جم', category: 'STAPLES', purchasePrice: 0.135, sellingPrice: 0.200, vatRate: 10.0, minThreshold: 40, maxThreshold: 200 },
  { barcode: '6281014001019', name: 'KDD Tomato Paste 135g', name_ar: 'معجون طماطم كي دي دي 135 جم', category: 'STAPLES', purchasePrice: 0.120, sellingPrice: 0.200, vatRate: 0.0, minThreshold: 24, maxThreshold: 96 },
  { barcode: '6281015001018', name: 'Foul Medames Canned 400g', name_ar: 'فول مدمس معلب 400 جم', category: 'STAPLES', purchasePrice: 0.210, sellingPrice: 0.350, vatRate: 0.0, minThreshold: 12, maxThreshold: 60 },
  { barcode: '6281016001017', name: 'Al Alali Light Meat Tuna 170g', name_ar: 'تونة العلالي 170 جم', category: 'STAPLES', purchasePrice: 0.450, sellingPrice: 0.650, vatRate: 0.0, minThreshold: 12, maxThreshold: 48 },

  // Frozen & Ice Cream
  { barcode: '6281017001016', name: 'Sadia Frozen Chicken 1000g', name_ar: 'دجاج ساديا مجمد 1000 جم', category: 'FROZEN', purchasePrice: 1.150, sellingPrice: 1.500, vatRate: 0.0, minThreshold: 8, maxThreshold: 40 },
  { barcode: '6281017002013', name: 'Americana Chicken Nuggets 400g', name_ar: 'ناجتس دجاج أمريكانا 400 جم', category: 'FROZEN', purchasePrice: 1.100, sellingPrice: 1.450, vatRate: 10.0, minThreshold: 6, maxThreshold: 24 },
  { barcode: '6281017003010', name: 'Lamb Weston French Fries 1kg', name_ar: 'بطاطس مقلية مجمدة 1 كجم', category: 'FROZEN', purchasePrice: 0.950, sellingPrice: 1.350, vatRate: 10.0, minThreshold: 6, maxThreshold: 24 },

  // Household, Cleaning & Personal Care
  { barcode: '6281019001014', name: 'Fairy Dishwashing Liquid 400ml', name_ar: 'فيري سائل غسيل الصحون 400 مل', category: 'HOUSEHOLD', purchasePrice: 0.650, sellingPrice: 0.900, vatRate: 10.0, minThreshold: 6, maxThreshold: 30 },
  { barcode: '6281019002011', name: 'Tide Laundry Detergent 1.5kg', name_ar: 'مسحوق غسيل تايد 1.5 كجم', category: 'HOUSEHOLD', purchasePrice: 1.650, sellingPrice: 2.200, vatRate: 10.0, minThreshold: 6, maxThreshold: 24 },
  { barcode: '6281019003018', name: 'Dettol Antiseptic Liquid 250ml', name_ar: 'ديتول مطهر 250 مل', category: 'HOUSEHOLD', purchasePrice: 1.050, sellingPrice: 1.450, vatRate: 10.0, minThreshold: 6, maxThreshold: 24 },
  { barcode: '6281019004015', name: 'Fine Facial Tissues Box (150s)', name_ar: 'مناديل فاين 150 منديل', category: 'HOUSEHOLD', purchasePrice: 0.280, sellingPrice: 0.450, vatRate: 10.0, minThreshold: 12, maxThreshold: 60 },
  { barcode: '6281019005012', name: 'Garbage Bags Roll Heavy Duty (20s)', name_ar: 'أكياس قمامة شديدة التحمل', category: 'HOUSEHOLD', purchasePrice: 0.450, sellingPrice: 0.700, vatRate: 10.0, minThreshold: 10, maxThreshold: 48 },
  { barcode: '6281020001010', name: 'Lifebuoy Total Soap Bar 125g', name_ar: 'صابون لايف بوي 125 جم', category: 'PERSONAL_CARE', purchasePrice: 0.240, sellingPrice: 0.350, vatRate: 10.0, minThreshold: 12, maxThreshold: 48 },
  { barcode: '6281020002017', name: 'Colgate Toothpaste 75ml', name_ar: 'معجون أسنان كولجيت 75 مل', category: 'PERSONAL_CARE', purchasePrice: 0.450, sellingPrice: 0.650, vatRate: 10.0, minThreshold: 8, maxThreshold: 36 },
  { barcode: '6281020003014', name: 'Head & Shoulders Shampoo 200ml', name_ar: 'شامبو هيد أند شولدرز 200 مل', category: 'PERSONAL_CARE', purchasePrice: 1.250, sellingPrice: 1.750, vatRate: 10.0, minThreshold: 6, maxThreshold: 24 },

  // Daily Produce (Weighed / PLU items)
  { barcode: '2000010000001', name: 'Fresh Tomatoes (1kg)', name_ar: 'طماطم طازجة 1 كجم', category: 'PRODUCE', purchasePrice: 0.350, sellingPrice: 0.550, vatRate: 0.0, minThreshold: 5, maxThreshold: 40, isWeighedItem: true, pluCode: '101' },
  { barcode: '2000010000002', name: 'Red Onions (1kg)', name_ar: 'بصل أحمر 1 كجم', category: 'PRODUCE', purchasePrice: 0.280, sellingPrice: 0.450, vatRate: 0.0, minThreshold: 5, maxThreshold: 50, isWeighedItem: true, pluCode: '102' },
  { barcode: '2000010000003', name: 'Potatoes (1kg)', name_ar: 'بطاطس 1 كجم', category: 'PRODUCE', purchasePrice: 0.280, sellingPrice: 0.450, vatRate: 0.0, minThreshold: 5, maxThreshold: 50, isWeighedItem: true, pluCode: '103' },
  { barcode: '2000010000004', name: 'Cavendish Bananas (1kg)', name_ar: 'موز طازج 1 كجم', category: 'PRODUCE', purchasePrice: 0.420, sellingPrice: 0.650, vatRate: 0.0, minThreshold: 5, maxThreshold: 30, isWeighedItem: true, pluCode: '104' },
  { barcode: '2000010000005', name: 'Cucumber Local (1kg)', name_ar: 'خيار محلي 1 كجم', category: 'PRODUCE', purchasePrice: 0.320, sellingPrice: 0.500, vatRate: 0.0, minThreshold: 5, maxThreshold: 30, isWeighedItem: true, pluCode: '105' },
  { barcode: '2000010000006', name: 'Green Chili / Pepper (1kg)', name_ar: 'فلفل أخضر حار 1 كجم', category: 'PRODUCE', purchasePrice: 0.650, sellingPrice: 0.950, vatRate: 0.0, minThreshold: 2, maxThreshold: 15, isWeighedItem: true, pluCode: '106' },
  { barcode: '2000010000007', name: 'Yellow Lemons (1kg)', name_ar: 'ليمون أصفر 1 كجم', category: 'PRODUCE', purchasePrice: 0.550, sellingPrice: 0.850, vatRate: 0.0, minThreshold: 3, maxThreshold: 20, isWeighedItem: true, pluCode: '107' },
  { barcode: '2000010000008', name: 'Red Apples (1kg)', name_ar: 'تفاح أحمر 1 كجم', category: 'PRODUCE', purchasePrice: 0.650, sellingPrice: 0.950, vatRate: 0.0, minThreshold: 4, maxThreshold: 25, isWeighedItem: true, pluCode: '108' }
];

export function getCatalogSeedSummary() {
  const categoryCounts: Record<string, number> = {};
  for (const item of GCC_STARTER_CATALOG_BH) {
    categoryCounts[item.category] = (categoryCounts[item.category] || 0) + 1;
  }
  return {
    packId: 'GCC_BH_COLDSTORE_STARTER_V1',
    totalSkus: GCC_STARTER_CATALOG_BH.length,
    categories: categoryCounts
  };
}
