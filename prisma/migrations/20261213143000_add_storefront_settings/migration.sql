CREATE TABLE "StorefrontSettings" (
    "id" TEXT NOT NULL DEFAULT 'global',
    "siteName" VARCHAR(120) NOT NULL,
    "tagline" VARCHAR(160),
    "aboutTitle" VARCHAR(120) NOT NULL,
    "aboutDescription" VARCHAR(1000) NOT NULL,
    "contactPhone" VARCHAR(40),
    "contactAddress" VARCHAR(240),
    "whatsappUrl" VARCHAR(500),
    "facebookUrl" VARCHAR(500),
    "instagramUrl" VARCHAR(500),
    "mapQuery" VARCHAR(240),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "StorefrontSettings_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "StorefrontSettings_singleton_check" CHECK ("id" = 'global')
);

INSERT INTO "StorefrontSettings" (
    "id",
    "siteName",
    "tagline",
    "aboutTitle",
    "aboutDescription",
    "contactPhone",
    "contactAddress",
    "whatsappUrl",
    "facebookUrl",
    "instagramUrl",
    "mapQuery"
)
VALUES (
    'global',
    'Ouou Accessoires',
    'Les détails qui font votre style.',
    'Ouou Accessoires',
    'Des accessoires choisis avec soin pour ajouter une touche personnelle à votre style, chaque jour.',
    '+216 20 000 801',
    'Bizerte, Tunisie',
    'https://wa.me/21620000801',
    'https://www.facebook.com/profile.php?id=61592019022753',
    NULL,
    'Bizerte, Tunisie'
)
ON CONFLICT ("id") DO NOTHING;
