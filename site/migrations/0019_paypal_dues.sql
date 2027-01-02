-- One-time backfill of legacy PayPal subscription dues. PayPal is no longer
-- integrated in the Worker; these values come from the PayPal Subscriptions API
-- and, for older subscriptions without a plan, the PayPal Transactions API.
-- Subscriptions were found through both member notes and three years of
-- transaction history. Multiple ongoing subscriptions for the same member are
-- summed when they share an interval. Canceled subscriptions and an older
-- classic recurring-payment profile that the API cannot resolve stay untracked,
-- matching Stripe (which only tracks ongoing subscriptions). Stripe is always
-- authoritative: existing dues and any member with a Stripe customer or
-- subscription are left untouched, even when their Stripe dues are null.
WITH paypal_dues(member_id, cents, interval) AS (
  VALUES
    ('0ca42a010f898676b6eabdfe70c90f3c', 1500, 'month'),   -- I-NPDXXH8G0P90 (active)
    ('0ef1bd0159463a2e6181955c5da7821e', 15000, 'year'),   -- I-L6S0E574D3JA (active)
    ('35d07dd223abbf64ee190f881a19dcf9', 1500, 'month'),   -- I-MG6C06T203T4 (suspended)
    ('36aaef6dbfe842759fb1e53bbed5999a', 4000, 'month'),   -- I-NGYU37E643D1 (active)
    ('3cfe42018e894ed96c8ca81298f6dcc8', 25000, 'year'),   -- I-SU6FSNCANG9Y (active, no plan)
    ('3db99aad86c950f647b9a2f400cc89bb', 40000, 'year'),   -- I-DX88A5A69T8X (active)
    ('3ef358e7131053214a964b0b1d39d522', 15000, 'year'),   -- I-HXEUSBBLDXP0 (suspended)
    ('45e5a039a8b267b930fef1ce0f3c9f02', 4000, 'month'),   -- I-EFYL575E37YP (suspended)
    ('51bb35797360df299a63772ede535d34', 1500, 'month'),   -- I-HKVHMRYA78MU (active)
    ('5ad84a6eefb9c68308628172a46b1950', 4000, 'month'),   -- I-FYM9L2B1PJ3L (suspended)
    ('643b062464dcd4797c2049f1f4fb6a8d', 25000, 'year'),   -- I-MMNP85FY67WD (active, no plan)
    ('6ac723ad90854beb62a718c290924df1', 3000, 'month'),   -- I-CN09YHCYX6MY (active)
    ('6c5ee430ce6db02e55dbb40cc2dc42b0', 4000, 'month'),   -- I-LYJL4D3DS5W2 (suspended)
    ('6f06b23b23200d1031548ce1c3fcd4fc', 25000, 'year'),   -- I-RP3ALPLHFY5V (active)
    ('6f2118546ad7a2c29fa7418e29ae86c5', 15000, 'year'),   -- I-MF057MRHRB2P (active)
    ('7260efc6cfe4263564af39884c72c8d0', 4000, 'month'),   -- I-NS59HVD1KLK6 (active)
    ('783050329e45a6c85319040d6ac13ca7', 3000, 'month'),   -- I-9KSH8ETHMNF8 + I-EE5RJWLU3B90 (suspended)
    ('7c0a378cca434fde84aebbac95bf25ca', 25000, 'year'),   -- I-FGSSWG3HVFGK (active, no plan)
    ('7dc24226a1c2f6ddbf774845d0059a49', 4000, 'month'),   -- I-3JRNWX9F2JNE (active)
    ('80c0897543baa23fe043142715d5e561', 15000, 'year'),   -- I-0ETHA77WFR1V (active)
    ('837f53e8209a8b5a52d7ace220f67a19', 25000, 'year'),   -- I-SUGE8P42EEBJ (active)
    ('838d2f8fbb63e38dcb7849050fcce2e0', 3000, 'month'),   -- I-UCSWJ0SWF88W (active)
    ('8520edede0c88c2b40288285b036f8be', 65000, 'year'),   -- I-D8EB7UDWJS0B + I-KJV95DJ5T7RJ (active)
    ('8c77e484f8850ede84b1b3b7e5d05e66', 25000, 'year'),   -- I-4E716NCVTBKT (active)
    ('994fcb03b82b85b5cf8d2a2cf06024ff', 1500, 'month'),   -- I-6KK3LVHA53M8 (active)
    ('a32366932bc56be6a1a650db45576425', 15000, 'year'),   -- I-G1VCWLA1G8C4 (suspended)
    ('b2eeed65a5afc49ee00add420e09f9a1', 15000, 'year'),   -- I-BH07WH3PBRYM (active)
    ('b7807c44f2410ca995e384ed1d6112da', 15000, 'year'),   -- I-PSAS0G3PE0PU (active)
    ('bc176184207564951343f4021aa25270', 3000, 'month'),   -- I-00BAD1WYRR5X (active)
    ('c0bc2a881f274b5ebe151dc9cbaf9f05', 12000, 'year'),   -- I-F4LX6A0ASU4W (active)
    ('c0bff01ee2fd5dfd925df6207365f5bd', 1500, 'month'),   -- I-DEU6HA0YB4DH (active)
    ('c24ddffc16c0da49139566a0591ee6db', 15000, 'year'),   -- I-EU569UP7NJ48 (active)
    ('cc23eed31177624a92ceedfd6980419a', 45000, 'year'),   -- I-090P1XL3LDX7 + I-3TC2E4T10HUX (active, no plan)
    ('d0702752a63eeba598cdbf8e18fcc4a3', 15000, 'year'),   -- I-3NJ1P91J70GB (active; also active Stripe, not applied)
    ('d62757ab9f442c130ee60b0d04cf6432', 25000, 'year'),   -- I-0KG4TBMCGSDP (active)
    ('e2ae0740fcf9409cae578d3d5caf7b97', 15000, 'year'),   -- I-HP46M3J9DK07 (active)
    ('e4c33af5300ec98f0ec8574e77cbba37', 20000, 'year'),   -- I-D3X04XBSRF43 (active, no plan)
    ('f750c847fd7b037d6254b2b415b295d4', 25000, 'year'),   -- I-RT1N35KBK268 (active, no plan)
    ('fec309abd61d4ab1309588a37ee5484c', 2500, 'month')    -- I-SD6C62D1LSRX + I-SJN7357X5TBK (active; also active Stripe, not applied)
)
UPDATE members SET dues_cents = paypal_dues.cents, dues_interval = paypal_dues.interval
FROM paypal_dues
WHERE members.member_id = paypal_dues.member_id
  AND members.dues_cents IS NULL
  AND members.dues_interval IS NULL
  AND members.stripe_customer_id IS NULL
  AND members.stripe_subscription_id IS NULL;
