"""Jalali (Shamsi) calendar helpers — extracted from telegram.py (v3.9.30,
low-risk modularization; pure functions, no state, no I/O).
"""
import re

# --------------------------------------------------------------------------
# Jalali (Shamsi) calendar — internal conversion, no external dependency.
# Arithmetic algorithm (33-year-cycle breaks table); exact for the whole
# supported range, including leap Esfand. Month lengths: Farvardin..Shahrivar
# 31, Mehr..Bahman 30, Esfand 29 (30 in a leap year).
# --------------------------------------------------------------------------
JALALI_MONTHS_FA = ("فروردین", "اردیبهشت", "خرداد", "تیر", "مرداد", "شهریور",
                    "مهر", "آبان", "آذر", "دی", "بهمن", "اسفند")
JALALI_WEEKDAYS_FA = ("دوشنبه", "سه‌شنبه", "چهارشنبه", "پنجشنبه", "جمعه",
                      "شنبه", "یکشنبه")  # index = Python weekday() Mon..Sun
_JALALI_BREAKS = (-61, 9, 38, 199, 426, 686, 756, 818, 1111, 1181, 1210,
                  1635, 2060, 2097, 2192, 2262, 2324, 2394, 2456, 3178)
_FA_DIGITS = str.maketrans("0123456789", "۰۱۲۳۴۵۶۷۸۹")
_TO_ASCII_DIGITS = str.maketrans("۰۱۲۳۴۵۶۷۸۹٠١٢٣٤٥٦٧٨٩",
                                 "01234567890123456789")


def fa_digits(text):
    return str(text).translate(_FA_DIGITS)


def _tdiv(a, b):
    q = abs(a) // abs(b)
    return q if (a < 0) == (b < 0) else -q


def _tmod(a, b):
    return a - _tdiv(a, b) * b


def _jal_cal(jy):
    """(leap, gregorian_year, march_day): leap == 0 means jy is a leap year;
    Farvardin 1 of jy falls on March `march_day` of gregorian_year."""
    breaks = _JALALI_BREAKS
    if not (breaks[0] <= jy < breaks[-1]):
        raise ValueError(f"Jalali year {jy} out of supported range")
    gy = jy + 621
    leap_j = -14
    jp = breaks[0]
    jump = 0
    for jm in breaks[1:]:
        jump = jm - jp
        if jy < jm:
            break
        leap_j += _tdiv(jump, 33) * 8 + _tdiv(_tmod(jump, 33), 4)
        jp = jm
    n = jy - jp
    leap_j += _tdiv(n, 33) * 8 + _tdiv(_tmod(n, 33) + 3, 4)
    if _tmod(jump, 33) == 4 and jump - n == 4:
        leap_j += 1
    leap_g = _tdiv(gy, 4) - _tdiv((_tdiv(gy, 100) + 1) * 3, 4) - 150
    march = 20 + leap_j - leap_g
    if jump - n < 6:
        n = n - jump + _tdiv(jump + 4, 33) * 33
    leap = _tmod(_tmod(n + 1, 33) - 1, 4)
    if leap == -1:
        leap = 4
    return leap, gy, march


def jalali_is_leap(jy):
    return _jal_cal(jy)[0] == 0


def jalali_month_length(jy, jm):
    if not 1 <= jm <= 12:
        raise ValueError(f"Jalali month {jm} out of range")
    if jm <= 6:
        return 31
    if jm <= 11:
        return 30
    return 30 if jalali_is_leap(jy) else 29


def _g2d(gy, gm, gd):
    d = ((_tdiv((gy + _tdiv(gm - 8, 6) + 100100) * 1461, 4)
          + _tdiv(153 * _tmod(gm + 9, 12) + 2, 5) + gd - 34840408))
    return d - _tdiv(_tdiv(gy + 100100 + _tdiv(gm - 8, 6), 100) * 3, 4) + 752


def _d2g(jdn):
    j = 4 * jdn + 139361631
    j += _tdiv(_tdiv(4 * jdn + 183187720, 146097) * 3, 4) * 4 - 3908
    i = _tdiv(_tmod(j, 1461), 4) * 5 + 308
    gd = _tdiv(_tmod(i, 153), 5) + 1
    gm = _tmod(_tdiv(i, 153), 12) + 1
    gy = _tdiv(j, 1461) - 100100 + _tdiv(8 - gm, 6)
    return gy, gm, gd


def _j2d(jy, jm, jd):
    _leap, gy, march = _jal_cal(jy)
    return (_g2d(gy, 3, march)
            + (jm - 1) * 31 - _tdiv(jm, 7) * (jm - 7) + jd - 1)


def _d2j(jdn):
    gy = _d2g(jdn)[0]
    jy = gy - 621
    _leap, _gy, march = _jal_cal(jy)
    jdn1f = _g2d(gy, 3, march)
    k = jdn - jdn1f
    if k >= 0:
        if k <= 185:
            return jy, 1 + _tdiv(k, 31), _tmod(k, 31) + 1
        k -= 186
    else:
        jy -= 1
        k += 179
        if _jal_cal(jy + 1)[0] == 1:  # previous year was leap
            k += 1
    return jy, 7 + _tdiv(k, 30), _tmod(k, 30) + 1


def jalali_to_gregorian(jy, jm, jd):
    if not (1 <= jm <= 12 and 1 <= jd <= jalali_month_length(jy, jm)):
        raise ValueError(f"invalid Jalali date {jy}-{jm}-{jd}")
    return _d2g(_j2d(jy, jm, jd))


def gregorian_to_jalali(gy, gm, gd):
    return _d2j(_g2d(gy, gm, gd))


def format_jalali(jy, jm, jd):
    """Persian display, e.g. «۲۱ آذر ۱۴۰۵»."""
    return fa_digits(f"{jd} {JALALI_MONTHS_FA[jm - 1]} {jy}")


def jalali_of_date(d):
    """(jy, jm, jd) for a datetime.date / datetime."""
    return gregorian_to_jalali(d.year, d.month, d.day)


def parse_jalali_date(text):
    """Parse a Jalali date: 1405-09-21 / ۱۴۰۵/۹/۲۱ / «۲۱ آذر ۱۴۰۵».

    Returns (jy, jm, jd); raises ValueError on anything ambiguous or
    invalid — callers must clarify with the owner, never guess."""
    raw = str(text or "").strip().translate(_TO_ASCII_DIGITS)
    raw = raw.replace("‌", " ").strip()
    m = re.fullmatch(r"(\d{3,4})[-/.](\d{1,2})[-/.](\d{1,2})", raw)
    if m:
        jy, jm, jd = (int(x) for x in m.groups())
    else:
        parts = raw.split()
        month_at = [i for i, p in enumerate(parts) if p in JALALI_MONTHS_FA]
        nums = [p for p in parts if p.isdigit()]
        if len(parts) != 3 or len(month_at) != 1 or len(nums) != 2:
            raise ValueError(f"cannot parse Jalali date {text!r}")
        jm = JALALI_MONTHS_FA.index(parts[month_at[0]]) + 1
        a, b = (int(x) for x in nums)
        # «۲۱ آذر ۱۴۰۵» (day first) or «آذر ۲۱ ۱۴۰۵»; the year is the
        # 3-4 digit number, the day the 1-2 digit one.
        if a >= 100 and b < 100:
            jy, jd = a, b
        elif b >= 100 and a < 100:
            jd, jy = a, b
        else:
            raise ValueError(f"ambiguous Jalali date {text!r}")
    if not (1 <= jm <= 12 and 1 <= jd <= jalali_month_length(jy, jm)):
        raise ValueError(f"invalid Jalali date {text!r}")
    return jy, jm, jd


def parse_jalali_datetime(text):
    """Parse «1405-09-21T09:00», «۲۱ آذر ۱۴۰۵ ۰۹:۰۰» or a bare date.

    Returns ((jy, jm, jd), 'HH:MM' or None)."""
    raw = str(text or "").strip().translate(_TO_ASCII_DIGITS)
    m = re.search(r"(\d{1,2}):(\d{2})\s*$", raw)
    hm = None
    date_part = raw
    if m:
        h, mn = int(m.group(1)), int(m.group(2))
        if not (0 <= h <= 23 and 0 <= mn <= 59):
            raise ValueError(f"invalid time in {text!r}")
        hm = f"{h:02d}:{mn:02d}"
        date_part = raw[:m.start()].strip().rstrip("T").strip()
    return parse_jalali_date(date_part), hm


