'use strict';

/**
 * Marketing Activities (MA). Dec 3, 2026.
 *
 * The values a Zoho Books Manual Journal needs, as read from the live org
 * (Getmeds Philippines Inc., 714292728) on Dec 3, 2026. They are only the
 * FALLBACK: services/marketingActivityService.js asks Zoho for the current list
 * first (GET /settings/fields?entity=journal) and uses these when Zoho cannot be
 * read (mock mode, dry run, or Zoho down). A value added in Zoho later therefore
 * shows up without a code change, as long as Zoho can be reached.
 *
 * Journal custom fields (all on entity "journal"):
 *   cf_department  dropdown, REQUIRED by Zoho
 *   cf_company     dropdown, REQUIRED by Zoho (Getmeds / 2MG; Finance picks it, it follows the bank)
 *   cf_pic         dropdown, optional (the territory / person in charge)
 *   cf_entry_number  auto-number (EN-xxxx). Zoho fills it in; never sent from here.
 */

const JOURNAL_FIELD_IDS = {
  cf_department: '2254168001927737234',
  cf_company: '2254168001927737268',
  cf_pic: '2254168002002620081'
};

const DEPARTMENTS = [
  'MSA', 'B2C', 'Pharmacy', 'Admin', 'Executives', 'Finance', 'HR', 'Bidding', 'Procurement', 'Regulatory',
  'Business Development', 'B2B CRR', 'B2B NBD', 'Telesales', 'CLIP', 'DSWD/PCSO', 'STC', 'MODERN TRADE', 'B&B',
  'MD TELESALES'
];

const COMPANIES = ['Getmeds', '2MG'];

const PICS = [
  'B2B | Fritzie Rosann Mier', 'B2B | DHON VALLEJOS', 'B2B | Jessa Domino', 'B2B | LONIE', 'B2B | Pillow',
  'B2B | FLOREMEL TAN MEDINA', 'B2C | CJ Gutierrez', 'B2C | Mary Jane Vinas', 'B&B | E. RODRIGUEZ', 'B&B | EAST AVE',
  'B&B | TAFT', 'CLIDP | Annie Maglatang', 'CLIDP | NICKA', 'DSWD', 'Honey Cordero', 'HOS | BAGUIO', 'HOS | BICOL',
  'HOS | CABANATUAN', 'HOS | CAMANAVA', 'HOS I GENSAN', 'HOS | CAVITE', 'HOS | CDO', 'HOS | COMMONWEALTH',
  'HOS | SOUTH DAVAO ', 'HOS | NORTH DAVAO', 'HOS | LAGUNA', 'HOS | LAS PINAS', 'HOS | MANILA VACANT', 'HOS | MARIKINA',
  'HOS | NORTH CEBU', 'HOS | PABAZA VACANT', 'HOS I PALAWAN', 'HOS | PASAY', 'HOS | QUEZON PROVINCE', 'HOS | SOUTH CEBU',
  'HOS | TUGUEGARAO', 'HOS | ZAMBOANGA', 'STC | CDO', 'STC | CEBU', 'STC | COMMONWEALTH', 'STC | KALAW', 'STC | LAGUNA',
  'STC | ORTIGAS VACANT', 'DSM | NCR NORTH', 'DSM | NCR SOUTH', 'DSM | NORTH LUZON', 'DSM | SOUTH LUZON', 'DSM | VISAYAS',
  'DSM | MINDANAO', 'NSM | HOSPITAL DIVISION', 'NSM | PRESCRIPTION BUSINESS', 'NSM | MODERN TRADE', 'NSM | B2B',
  'MT | ARLENE', 'MT | JASPER', 'HOS | ILOILO', 'URO | SOUTH LUZON', 'STC | DAVAO', 'STC | NCL', 'STC | PASIG',
  'STC | ILOILO', 'HOS | PARANAQUE'
];

/** "Type of activity" from the old Google Form (Marketing Activities Tracker 2026). "Other" takes free text. */
const ACTIVITY_TYPES = [
  'Breakfast', 'Flight Ticket', 'Hotel Accommodation', 'Registration for Convention', 'RTD', 'Dine Out',
  'Convention Sponsorship', 'Product Presentation', 'Vehicle Sponsorship', 'Team Building Sponsorship',
  'Food Sponsorship', 'Product Inclusion Fee', 'Post Graduate Sponsorship', 'Birthday Activity', 'Snack Attack',
  'Anniversary Sponsorship'
];

/** Zoho's limit on a journal's Notes. The form's Description is capped to it, so nothing is ever cut. */
const NOTES_MAX = 500;

/** Zoho Books: at most 5 attachments per journal, 10 MB each. */
const ZOHO_MAX_ATTACHMENTS = 5;
const ZOHO_MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;

/** The route used when a department has none of its own. */
const DEFAULT_ROUTE = '*';

/**
 * Dec 4, 2026: ROMI (services/romi.js).
 * Product cost is confidential: only these roles see unit cost, COGS and gross profit. Approvers see
 * the ROMI they decide on; the requester and Team Leads see net revenue and ROAS.
 */
const COST_ROLES = ['finance', 'management', 'admin'];
// Dec 5, 2026: expected return of an activity = fund requested × this (services/romi.js target).
const ROI_TARGET_MULTIPLIER = 10;
// Dec 7, 2026: a tagged client's commitment date = the activity's end date + this many months, unless
// Admin sets another number for the Department (Marketing settings).
const DEFAULT_COMMITMENT_MONTHS = 3;

/**
 * Dec 4, 2026: what the fund is for, one choice per MKTG.
 *   cash_advance   money released before the activity, liquidated after it
 *   reimbursement  the requester already paid: bank details AND a receipt are required; Finance cannot
 *                  release it without the receipt; it closes when posted (no liquidation)
 *   sponsorship    the sponsored party's ACKNOWLEDGEMENT LETTER is required with the request; Finance
 *                  cannot release it without one. Bank details are optional:
 *                    given   Finance pays the sponsored party directly, no liquidation; it waits for the
 *                            receipt (which only exists after the money is sent) and closes when uploaded
 *                    blank   released like a cash advance and liquidated as usual
 */
const REQUEST_TYPES = {
  cash_advance: 'Cash advance',
  reimbursement: 'Reimbursement',
  sponsorship: 'Sponsorship'
};
const BANK_REQUIRED_FOR = ['reimbursement'];
/** Suggestions for Bank name (typing another is allowed). */
const BANK_NAMES = ['BDO', 'BPI', 'Metrobank', 'Landbank', 'PNB', 'Security Bank', 'UnionBank', 'RCBC', 'China Bank',
  'EastWest', 'Maybank', 'PSBank', 'AUB', 'Robinsons Bank', 'GCash', 'Maya'];
/**
 * Selling prices on the MKTG form are taken as billed, VAT INCLUDED (Zoho prices Sales Orders with VAT
 * inside the rate), so VAT is taken out to get net sales. The unit cost is Zoho's item purchase_rate,
 * and it is on the SAME basis, VAT included: checked on the live catalogue (Dec 4, 2026, 3,190 items
 * with both), the price-to-cost markups (1.110 and 1.188) are the same for 12% and VAT-exempt items,
 * which would not be so if only the price carried VAT. So VAT is taken out of the cost as well.
 */
const ROMI_COST_INCLUDES_VAT = true;

module.exports = {
  JOURNAL_FIELD_IDS, DEPARTMENTS, COMPANIES, PICS, ACTIVITY_TYPES, NOTES_MAX,
  ZOHO_MAX_ATTACHMENTS, ZOHO_MAX_ATTACHMENT_BYTES, DEFAULT_ROUTE, COST_ROLES, ROMI_COST_INCLUDES_VAT, ROI_TARGET_MULTIPLIER, DEFAULT_COMMITMENT_MONTHS,
  REQUEST_TYPES, BANK_REQUIRED_FOR, BANK_NAMES
};
