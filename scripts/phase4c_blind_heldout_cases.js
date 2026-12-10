'use strict';

/**
 * Blind held-out payee extraction dataset (44 realistic Indian bank narrations).
 * Written BEFORE inspecting descriptionNormalizer.service.js and NEVER tuned to.
 *
 * Covers styles outside the 11 synthetic prompt examples:
 * - RTGS, ECOM, DC, CHQ / CLG, UPI collect, two-line wraps, lower-case,
 *   bank-specific prefixes (MMT, VIN, VPS, INB, TPT, BIL, BBPS, BY/TO TRANSFER).
 */
module.exports = [
  // RTGS (4)
  {
    id: 'rtgs_1',
    style: 'RTGS',
    raw: 'RTGS-ICICR52026040199887766-ACME INFRASTRUCTURE PVT LTD-ICIC0000104',
    expectedDisplay: 'Acme Infrastructure Pvt Ltd',
  },
  {
    id: 'rtgs_2',
    style: 'RTGS',
    raw: 'RTGS CR/HDFCR52026051211223344/BHARAT LOGISTICS SOLUTIONS/INV 409',
    expectedDisplay: 'Bharat Logistics Solutions',
  },
  {
    id: 'rtgs_3',
    style: 'RTGS',
    raw: 'RTGS/SBINR2026060212345678/MEHTA STEEL TRADERS CO/SBIN0001234',
    expectedDisplay: 'Mehta Steel Traders Co',
  },
  {
    id: 'rtgs_4',
    style: 'RTGS',
    raw: 'BY TRANSFER-RTGS UTRN998877665544-ZENITH CONSULTING SERVICES',
    expectedDisplay: 'Zenith Consulting Services',
  },

  // ECOM (5)
  {
    id: 'ecom_1',
    style: 'ECOM',
    raw: 'ECOM PUR/411122XXXXXX8899/BOOKMYSHOW MUMBAI IN',
    expectedDisplay: 'Bookmyshow',
  },
  {
    id: 'ecom_2',
    style: 'ECOM',
    raw: 'ECOM/ZOMATO MEDIA PVT LTD/ORDER 8899112233/GURGAON',
    expectedDisplay: 'Zomato Media Pvt Ltd',
  },
  {
    id: 'ecom_3',
    style: 'ECOM',
    raw: 'VIN/ECOM/MAKE MY TRIP INDIA/MMT44556677',
    expectedDisplay: 'Make My Trip India',
  },
  {
    id: 'ecom_4',
    style: 'ECOM',
    raw: 'ECOM TXN-DEBIT CARD 4321-MYNTRA DESIGNS-BENGALURU',
    expectedDisplay: 'Myntra Designs',
  },
  {
    id: 'ecom_5',
    style: 'ECOM',
    raw: 'ECOM-APPLE SERVICES INDIA-MUMBAI-REF 998123456',
    expectedDisplay: 'Apple Services India',
  },

  // DC / VPS / VIN Debit Card styles (5)
  {
    id: 'dc_1',
    style: 'DC',
    raw: 'DC POS 459112XXXXXX3344 DECATHLON SPORTS INDIA BANGALORE',
    expectedDisplay: 'Decathlon Sports India',
  },
  {
    id: 'dc_2',
    style: 'DC',
    raw: 'DC/PUR/STARBUCKS COFFEE/POS 44112233/CHENNAI',
    expectedDisplay: 'Starbucks Coffee',
  },
  {
    id: 'dc_3',
    style: 'DC',
    raw: 'VPS/DMART AVENUE SUPERMARTS/20260514/66778899/HYDERABAD',
    expectedDisplay: 'Dmart Avenue Supermarts',
  },
  {
    id: 'dc_4',
    style: 'DC',
    raw: 'DC WDL/HPCL PETROL PUMP/TXN 5566778899',
    expectedDisplay: 'HPCL Petrol Pump',
  },
  {
    id: 'dc_5',
    style: 'DC',
    raw: 'DC INTL POS-GITHUB INC-SAN FRANCISCO-USD 10.00',
    expectedDisplay: 'Github Inc',
  },

  // CHQ / CLG Cheque styles (4)
  {
    id: 'chq_1',
    style: 'CHQ',
    raw: 'CHQ PAID-004512-ARJUN VERMA',
    expectedDisplay: 'Arjun Verma',
  },
  {
    id: 'chq_2',
    style: 'CHQ',
    raw: 'CLG/CHQ NO 789012/SUNRISE APARTMENTS ASSOCIATION',
    expectedDisplay: 'Sunrise Apartments Association',
  },
  {
    id: 'chq_3',
    style: 'CHQ',
    raw: 'BY CLG-CHQ 112233-SHARMA HARDWARE AND PAINTS',
    expectedDisplay: 'Sharma Hardware And Paints',
  },
  {
    id: 'chq_4',
    style: 'CHQ',
    raw: 'TO CLG CHEQUE 554433 LAKSHMI CLINIC',
    expectedDisplay: 'Lakshmi Clinic',
  },

  // UPI collect & varied UPI styles (7)
  {
    id: 'upi_collect_1',
    style: 'UPI collect',
    raw: 'UPI/COLL/612345678901/BIGBASKET/bigbasket@icici/GROCERY',
    expectedDisplay: 'Bigbasket',
  },
  {
    id: 'upi_collect_2',
    style: 'UPI collect',
    raw: 'UPI-COLLECT-URBAN COMPANY-urbancompany@okaxis-445566778899-HOME CLEANING',
    expectedDisplay: 'Urban Company',
  },
  {
    id: 'upi_collect_3',
    style: 'UPI collect',
    raw: 'UPI/P2M/998877665544/SWIGGY INSTAMART/swiggyinstamart@ybl/INSTANT',
    expectedDisplay: 'Swiggy Instamart',
  },
  {
    id: 'upi_collect_4',
    style: 'UPI collect',
    raw: 'UPIAR/712345678901/DR/APOLLO PHARMACY/apollopharmacy@axl/MEDICINES',
    expectedDisplay: 'Apollo Pharmacy',
  },
  {
    id: 'upi_collect_5',
    style: 'UPI collect',
    raw: 'UPI/DR/812345678901/9811223344/9811223344@ybl/MILK BILL',
    expectedDisplay: 'Phone 9811223344',
  },
  {
    id: 'upi_collect_6',
    style: 'UPI collect',
    raw: 'UPI-919820112233-9820112233@okicici-KKBK0000123-778899001122-RENT',
    expectedDisplay: 'Phone 919820112233',
  },
  {
    id: 'upi_collect_7',
    style: 'UPI collect',
    raw: 'UPI/CR/554433221100/ANITA DESHMUKH/anita.d@oksbi/DINNER SPLIT',
    expectedDisplay: 'Anita Deshmukh',
  },

  // Two-line wraps (6)
  {
    id: 'wrap_1',
    style: 'Two-line wrap',
    raw: 'NEFT CR-HDFC0000240-APEX TECHNOLOGIES\nPRIVATE LIMITED-Salary May 2026',
    expectedDisplay: 'Apex Technologies Private Limited',
  },
  {
    id: 'wrap_2',
    style: 'Two-line wrap',
    raw: 'UPI/DR/445566778899/BALAJI PROVISION\nSTORE/balaji@okhdfcbank/RICE AND DAL',
    expectedDisplay: 'Balaji Provision Store',
  },
  {
    id: 'wrap_3',
    style: 'Two-line wrap',
    raw: 'ACH D-TATA CAPITAL HOUSING\nFINANCE LTD-7766554433',
    expectedDisplay: 'Tata Capital Housing Finance Ltd',
  },
  {
    id: 'wrap_4',
    style: 'Two-line wrap',
    raw: 'IMPS-612345678901-MOHAN LAL\nSHARMA-UTIB0000456-MONTHLY RENT',
    expectedDisplay: 'Mohan Lal Sharma',
  },
  {
    id: 'wrap_5',
    style: 'Two-line wrap',
    raw: 'POS 4321XXXXXXXX9876 RELIANCE\nFRESH SUPERMARKET PUNE',
    expectedDisplay: 'Reliance Fresh Supermarket',
  },
  {
    id: 'wrap_6',
    style: 'Two-line wrap',
    raw: 'BILLPAY/AIRTEL BROADBAND\nFIBER/CONS 8877665544',
    expectedDisplay: 'Airtel Broadband Fiber',
  },

  // Lower-case (6)
  {
    id: 'lower_1',
    style: 'Lower-case',
    raw: 'upi/dr/334455667788/ramesh kumar/ramesh@ybl/chai',
    expectedDisplay: 'Ramesh Kumar',
  },
  {
    id: 'lower_2',
    style: 'Lower-case',
    raw: 'neft-sbin0004321-suresh chandra gupta-rent payment',
    expectedDisplay: 'Suresh Chandra Gupta',
  },
  {
    id: 'lower_3',
    style: 'Lower-case',
    raw: 'pos si-spotify india pvt ltd mumbai',
    expectedDisplay: 'Spotify India Pvt Ltd',
  },
  {
    id: 'lower_4',
    style: 'Lower-case',
    raw: 'imps/p2a/998877665544/kavita nair/icic0000234',
    expectedDisplay: 'Kavita Nair',
  },
  {
    id: 'lower_5',
    style: 'Lower-case',
    raw: 'billpay-bescom electricity bill-acc 11223344',
    expectedDisplay: 'BESCOM Electricity Bill',
  },
  {
    id: 'lower_6',
    style: 'Lower-case',
    raw: 'upi-9845012345-9845012345@ibl-payment from phone',
    expectedDisplay: 'Phone 9845012345',
  },

  // Bank-specific prefixes (7)
  {
    id: 'bank_prefix_1',
    style: 'Bank-specific prefix',
    raw: 'MMT/IMPS/612345678901/RAJESHWARI ENTERPRISES/HDFC0001234',
    expectedDisplay: 'Rajeshwari Enterprises',
  },
  {
    id: 'bank_prefix_2',
    style: 'Bank-specific prefix',
    raw: 'INB/NEFT/KOTAKB2026050112/GREEN VALLEY DIAGNOSTICS/KKBK0000999',
    expectedDisplay: 'Green Valley Diagnostics',
  },
  {
    id: 'bank_prefix_3',
    style: 'Bank-specific prefix',
    raw: 'TPT-TRF TO 501002345678-PRADEEP KUMAR JAIN',
    expectedDisplay: 'Pradeep Kumar Jain',
  },
  {
    id: 'bank_prefix_4',
    style: 'Bank-specific prefix',
    raw: 'BIL/ONL/009988776655/ACT FIBERNET/BROADBAND',
    expectedDisplay: 'ACT Fibernet',
  },
  {
    id: 'bank_prefix_5',
    style: 'Bank-specific prefix',
    raw: 'BBPS/MAHADISCOM MSEDCL/990011223344/BILL',
    expectedDisplay: 'Mahadiscom MSEDCL',
  },
  {
    id: 'bank_prefix_6',
    style: 'Bank-specific prefix',
    raw: 'TO TRANSFER-UPI/DR/665544332211/BLINKIT GROCERS/blinkit@hdfcbank/UPI',
    expectedDisplay: 'Blinkit Grocers',
  },
  {
    id: 'bank_prefix_7',
    style: 'Bank-specific prefix',
    raw: 'MB:IMPS/443322110099/NARAYANA HEALTH CLINIC/SBIN0004567',
    expectedDisplay: 'Narayana Health Clinic',
  },
];
