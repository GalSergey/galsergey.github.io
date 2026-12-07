/*
 * jsonpath.js — точный порт jsonpath-ng 1.7.0 (диалект "ext") на JavaScript.
 * Это ровно та реализация JSONPath, которая используется в SAI/Processium
 * (сервис supportai-actions, response_extractor.py: from jsonpath_ng import ext).
 *
 * Портировано 1:1 из исходников jsonpath-ng 1.7.0:
 *   - lexer.py + ext/parser.py (ExtendedJsonPathLexer)
 *   - parser.py (JsonPathParser) + ext/parser.py (ExtentedJsonPathParser)
 *   - jsonpath.py (AST: Root, This, Child, Parent, Where, WhereNot, Descendants,
 *     Union, Intersect, Fields, Index, Slice)
 *   - ext/filter.py, ext/iterable.py, ext/string.py, ext/arithmetic.py
 *
 * Особенности диалекта ext (проверены зондами против реального Python):
 *   - фильтры: [?(expr & expr)], сравнение только с литералом (ID/число/bool),
 *     нет and/or/in/regex-метасимволов; "=~" — re.search по значению
 *   - "/" всегда лексится как SORT_DIRECTION (деление недоступно)
 *   - "|" связывает сильнее ".", "&" сильнее "|", where/wherenot — сильнее всех
 *   - именованные операторы: `len`, `keys`, `path`, `sorted`, `this`, `parent`,
 *     `split(chars, segment, max_split)`, `sub(/re/, repl)`, `str()`
 *   - сортировка: [/x] asc, [\x] desc, [/x,\y] несколько
 *   - Python-семантика ошибок: IndexError/TypeError/KeyError пробрасываются
 */
(function (global) {
'use strict';

// ===================== Python-семантика =====================

class PyError extends Error {
    constructor(pyType, msg) {
        super(pyType + ': ' + msg);
        this.pyType = pyType;
        this.pyMessage = msg;
        this.name = 'PyError';
    }
}

function pyTypeName(v) {
    if (v === null) return 'NoneType';
    if (Array.isArray(v)) return 'list';
    if (typeof v === 'boolean') return 'bool';
    if (typeof v === 'number') return Number.isInteger(v) ? 'int' : 'float';
    if (typeof v === 'string') return 'str';
    return 'dict';
}

// Python truthiness: 0, "", None, False, [], {} — ложь
function pyTruthy(v) {
    if (v === null || v === false) return false;
    if (typeof v === 'number') return v !== 0;
    if (typeof v === 'string') return v.length > 0;
    if (Array.isArray(v)) return v.length > 0;
    if (typeof v === 'object') return Object.keys(v).length > 0;
    return true;
}

function isDict(v) { return v !== null && typeof v === 'object' && !Array.isArray(v); }

function pyLen(v) {
    if (typeof v === 'string') return v.length;
    if (Array.isArray(v)) return v.length;
    if (isDict(v)) return Object.keys(v).length;
    throw new PyError('TypeError', "object of type '" + pyTypeName(v) + "' has no len()");
}

// Python int() — для коэрсии в фильтрах
function pyInt(v) {
    if (typeof v === 'boolean') return v ? 1 : 0;
    if (typeof v === 'number') {
        if (!isFinite(v)) throw new PyError('ValueError', 'cannot convert float ' + v + ' to integer');
        return Math.trunc(v);
    }
    if (typeof v === 'string') {
        const m = /^\s*([+-]?\d+)\s*$/.exec(v);
        if (!m) throw new PyError('ValueError', "invalid literal for int() with base 10: '" + v + "'");
        return parseInt(m[1], 10);
    }
    throw new PyError('TypeError',
        "int() argument must be a string, a bytes-like object or a real number, not '" + pyTypeName(v) + "'");
}

// Python ==: bool есть int; None == None; разные типы (кроме чисел) не равны
function pyEq(a, b) {
    if (a === null || b === null) return a === b;
    const an = typeof a === 'boolean' ? (a ? 1 : 0) : a;
    const bn = typeof b === 'boolean' ? (b ? 1 : 0) : b;
    if (typeof an === 'number' && typeof bn === 'number') return an === bn;
    if (typeof a === 'string' && typeof b === 'string') return a === b;
    return a === b && typeof a === typeof b;
}

// Python <, <=, >, >=: числа (вкл. bool) или строки; иначе TypeError
function pyCmp(a, b) {
    const an = typeof a === 'boolean' ? (a ? 1 : 0) : a;
    const bn = typeof b === 'boolean' ? (b ? 1 : 0) : b;
    if (typeof an === 'number' && typeof bn === 'number') return an < bn ? -1 : (an > bn ? 1 : 0);
    if (typeof a === 'string' && typeof b === 'string') return a < b ? -1 : (a > b ? 1 : 0);
    throw new PyError('TypeError',
        "'<' not supported between instances of '" + pyTypeName(a) + "' and '" + pyTypeName(b) + "'");
}

// Python str()
function pyStr(v) {
    if (v === null) return 'None';
    if (typeof v === 'boolean') return v ? 'True' : 'False';
    if (typeof v === 'number') return String(v);
    if (typeof v === 'string') return v;
    return pyRepr(v);
}

// Python repr() (для str() списков/словарей и вывода)
function pyRepr(v) {
    if (v === null) return 'None';
    if (typeof v === 'boolean') return v ? 'True' : 'False';
    if (typeof v === 'number') return String(v);
    if (typeof v === 'string') {
        let s = v.replace(/\\/g, '\\\\').replace(/'/g, "\\'")
                 .replace(/\n/g, '\\n').replace(/\t/g, '\\t').replace(/\r/g, '\\r');
        return "'" + s + "'";
    }
    if (Array.isArray(v)) return '[' + v.map(pyRepr).join(', ') + ']';
    if (isDict(v)) {
        const parts = [];
        for (const k of Object.keys(v)) parts.push(pyRepr(k) + ': ' + pyRepr(v[k]));
        return '{' + parts.join(', ') + '}';
    }
    return String(v);
}

// ===================== Лексер (порт PLY-лексера) =====================
// Порядок правил повторяет PLY: функции в порядке dir() (с учётом регистра:
// t_BOOL, t_SORT_DIRECTION, t_backquote, t_doublequote, t_FLOAT, t_ID,
// t_NUMBER, t_singlequote), затем строковое правило t_DOUBLEDOT, затем literals.

const RESERVED = { where: 'WHERE', wherenot: 'WHERENOT' };
const LITERALS = new Set(['*', '.', '[', ']', '(', ')', '$', ',', ':', '|', '&', '~', '?', '@', '+', '/', '-']);
// literals базового лексера — для квотинга полей в Fields.__str__
const BASE_LITERAL_CHARS = new Set('*'.split('').concat(['.', '[', ']', '(', ')', '$', ',', ':', '|', '&', '~']));

function lexQuoted(input, start, quote) {
    // состояние singlequote/doublequote/backquote: content [^q\\]+, escape \\., end q
    let value = '';
    let i = start;
    while (i < input.length) {
        const c = input[i];
        if (c === quote) return { value: value, end: i + 1 };
        if (c === '\\') {
            if (i + 1 >= input.length) break; // escape требует символ — EOF
            value += input[i + 1];
            i += 2;
            continue;
        }
        value += c;
        i++;
    }
    throw new PyError('JsonPathLexerError', 'Unexpected EOF in string literal or identifier');
}

function lex(input) {
    const tokens = [];
    let i = 0;
    let lineno = 1;
    let latestNewline = 0;
    const n = input.length;

    function push(type, value, pos) {
        tokens.push({ type: type, value: value, pos: pos, col: pos - latestNewline, lineno: lineno });
    }

    while (i < n) {
        const c = input[i];
        // t_ignore = ' \t'
        if (c === ' ' || c === '\t') { i++; continue; }
        // t_newline
        if (c === '\n') { lineno++; latestNewline = i; i++; continue; }

        let m;
        // t_BOOL: true|false
        if ((m = /^(true|false)/.exec(input.slice(i)))) {
            push('BOOL', m[1] === 'true', i);
            i += m[1].length;
            continue;
        }
        // t_FILTER_OP: =~|==?|<=|>=|!=|<|>
        if ((m = /^(=~|==?|<=|>=|!=|<|>)/.exec(input.slice(i)))) {
            push('FILTER_OP', m[1], i); i += m[1].length;
            continue;
        }
        // t_SORT_DIRECTION: ,?\s*(/|\\)
        if ((m = /^,?\s*([\/\\])/.exec(input.slice(i)))) {
            push('SORT_DIRECTION', m[1], i); i += m[0].length;
            continue;
        }
        // t_backquote
        if (c === '`') {
            const r = lexQuoted(input, i + 1, '`');
            push('NAMED_OPERATOR', r.value, i); i = r.end;
            continue;
        }
        // t_doublequote
        if (c === '"') {
            const r = lexQuoted(input, i + 1, '"');
            push('ID', r.value, i); i = r.end;
            continue;
        }
        // t_FLOAT: -?\d+\.\d+
        if ((m = /^-?\d+\.\d+/.exec(input.slice(i)))) {
            push('FLOAT', parseFloat(m[0]), i); i += m[0].length;
            continue;
        }
        // t_ID: @?[a-zA-Z_][a-zA-Z0-9_@\-]*
        if ((m = /^@?[a-zA-Z_][a-zA-Z0-9_@\-]*/.exec(input.slice(i)))) {
            const type = RESERVED[m[0]] || 'ID';
            push(type, m[0], i); i += m[0].length;
            continue;
        }
        // t_NUMBER: -?\d+
        if ((m = /^-?\d+/.exec(input.slice(i)))) {
            push('NUMBER', parseInt(m[0], 10), i); i += m[0].length;
            continue;
        }
        // t_singlequote
        if (c === "'") {
            const r = lexQuoted(input, i + 1, "'");
            push('ID', r.value, i); i = r.end;
            continue;
        }
        // t_DOUBLEDOT (строковое правило)
        if (c === '.' && input[i + 1] === '.') {
            push('DOUBLEDOT', '..', i); i += 2;
            continue;
        }
        // literals
        if (LITERALS.has(c)) {
            push(c, c, i); i++;
            continue;
        }
        // t_error
        throw new PyError('JsonPathLexerError',
            'Error on line ' + lineno + ', col ' + (i - latestNewline) + ': Unexpected character: ' + c + ' ');
    }
    return tokens;
}

// ===================== AST =====================

class DatumInContext {
    constructor(value, path, context) {
        this.value = value;
        this.path = path || new This();
        this.context = context === null || context === undefined ? null : DatumInContext.wrap(context);
    }
    static wrap(d) { return d instanceof DatumInContext ? d : new DatumInContext(d, null, null); }
}

class JSONPath {
    makeDatum(value) {
        return value instanceof DatumInContext ? value : new DatumInContext(value, new Root(), null);
    }
}

class Root extends JSONPath {
    find(data) {
        if (!(data instanceof DatumInContext)) return [new DatumInContext(data, new Root(), null)];
        if (data.context === null) return [new DatumInContext(data.value, new Root(), null)];
        return new Root().find(data.context);
    }
    toString() { return '$'; }
}

class This extends JSONPath {
    find(datum) { return [DatumInContext.wrap(datum)]; }
    toString() { return '`this`'; }
}

class Child extends JSONPath {
    constructor(left, right) { super(); this.left = left; this.right = right; }
    find(datum) {
        const out = [];
        for (const subdata of this.left.find(datum)) {
            for (const submatch of this.right.find(subdata)) out.push(submatch);
        }
        return out;
    }
    toString() { return this.left.toString() + '.' + this.right.toString(); }
}

class Parent extends JSONPath {
    find(datum) { datum = DatumInContext.wrap(datum); return [datum.context]; }
    toString() { return '`parent`'; }
}

class Where extends JSONPath {
    constructor(left, right) { super(); this.left = left; this.right = right; }
    find(data) {
        const out = [];
        for (const subdata of this.left.find(data)) {
            if (this.right.find(subdata).length) out.push(subdata);
        }
        return out;
    }
    toString() { return this.left.toString() + ' where ' + this.right.toString(); }
}

class WhereNot extends Where {
    find(data) {
        const out = [];
        for (const subdata of this.left.find(data)) {
            if (!this.right.find(subdata).length) out.push(subdata);
        }
        return out;
    }
    toString() { return this.left.toString() + ' wherenot ' + this.right.toString(); }
}

class Descendants extends JSONPath {
    constructor(left, right) { super(); this.left = left; this.right = right; }
    find(datum) {
        const leftMatches = this.left.find(datum);
        const self = this;
        function matchRecursively(d) {
            const rightMatches = self.right.find(d);
            let recursiveMatches = [];
            if (Array.isArray(d.value)) {
                for (let k = 0; k < d.value.length; k++) {
                    for (const sm of matchRecursively(new DatumInContext(d.value[k], new Index(k), d)))
                        recursiveMatches.push(sm);
                }
            } else if (isDict(d.value)) {
                for (const field of Object.keys(d.value)) {
                    for (const sm of matchRecursively(new DatumInContext(d.value[field], new Fields([field]), d)))
                        recursiveMatches.push(sm);
                }
            }
            return rightMatches.concat(recursiveMatches);
        }
        const out = [];
        for (const lm of leftMatches) for (const sm of matchRecursively(lm)) out.push(sm);
        return out;
    }
    toString() { return this.left.toString() + '..' + this.right.toString(); }
}

class Union extends JSONPath {
    constructor(left, right) { super(); this.left = left; this.right = right; }
    find(data) { return this.left.find(data).concat(this.right.find(data)); }
    toString() { return this.left.toString() + '|' + this.right.toString(); }
}

class Intersect extends JSONPath {
    constructor(left, right) { super(); this.left = left; this.right = right; }
    find() { throw new PyError('NotImplementedError', ''); }
    toString() { return this.left.toString() + '&' + this.right.toString(); }
}

class Fields extends JSONPath {
    constructor(fields, fromNumber) { super(); this.fields = fields; this.fromNumber = !!fromNumber; }
    reifiedFields(datum) {
        if (this.fields.indexOf('*') === -1) return this.fields;
        if (isDict(datum.value)) return Object.keys(datum.value);
        return [];
    }
    find(datum) {
        datum = DatumInContext.wrap(datum);
        const out = [];
        for (const field of this.reifiedFields(datum)) {
            if (!isDict(datum.value)) continue; // datum.value.get -> AttributeError -> None
            if (!Object.prototype.hasOwnProperty.call(datum.value, field)) continue;
            out.push(new DatumInContext(datum.value[field], new Fields([field]), datum));
        }
        return out;
    }
    toString() {
        const parts = this.fields.map(function (f) {
            f = String(f);
            for (const ch of f) { if (BASE_LITERAL_CHARS.has(ch)) return "'" + f + "'"; }
            return f;
        });
        return parts.join(',');
    }
}

class Index extends JSONPath {
    constructor(index) { super(); this.index = index; }
    find(datum) {
        datum = DatumInContext.wrap(datum);
        // if datum.value and len(datum.value) > index
        if (!pyTruthy(datum.value)) return [];
        if (!(pyLen(datum.value) > this.index)) return [];
        const v = datum.value;
        let idx = this.index;
        let item;
        if (Array.isArray(v) || typeof v === 'string') {
            let j = idx < 0 ? v.length + idx : idx;
            if (j < 0 || j >= v.length) throw new PyError('IndexError', 'list index out of range');
            item = v[j];
        } else if (isDict(v)) {
            // dict[int] -> KeyError
            throw new PyError('KeyError', String(idx));
        } else {
            // сюда не попадаем: pyLen уже бросил TypeError для не-контейнеров
            throw new PyError('TypeError', "object of type '" + pyTypeName(v) + "' has no len()");
        }
        return [new DatumInContext(item, this, datum)];
    }
    toString() { return '[' + this.index + ']'; }
}

class Slice extends JSONPath {
    constructor(start, end, step) { super(); this.start = start; this.end = end; this.step = step; }
    find(datum) {
        datum = DatumInContext.wrap(datum);
        if (!pyTruthy(datum.value)) return [];
        const v = datum.value;
        // dict, int (вкл. bool) или str -> заворачиваем в список из 1 элемента
        if (isDict(v) || typeof v === 'boolean' ||
            (typeof v === 'number' && Number.isInteger(v)) || typeof v === 'string') {
            return this.find(new DatumInContext([v], datum.path, datum.context));
        }
        // сюда попадают списки и нецелые числа; len(float) -> TypeError
        const len = pyLen(v);
        let indices;
        if (this.start === null && this.end === null && this.step === null) {
            indices = [];
            for (let k = 0; k < len; k++) indices.push(k);
        } else {
            indices = pySliceIndices(len, this.start, this.end, this.step);
        }
        const out = [];
        for (const k of indices) out.push(new DatumInContext(v[k], new Index(k), datum));
        return out;
    }
    toString() {
        if (this.start === null && this.end === null && this.step === null) return '[*]';
        return '[' + (this.start ? String(this.start) : '') +
            (this.end ? ':' + this.end : '') +
            (this.step ? ':' + this.step : '') + ']';
    }
}

// Точный порт CPython PySlice_AdjustIndices + итерация среза.
// None (null) обрабатывается отдельно от явных отрицательных значений:
// для step < 0 конец по умолчанию — сентинел -1 (до начала), и на него
// коррекция += len НЕ распространяется.
function pySliceIndices(len, start, end, step) {
    step = (step === null || step === undefined) ? 1 : step;
    if (step === 0) throw new PyError('ValueError', 'slice step cannot be zero');
    const noStart = (start === null || start === undefined);
    const noEnd = (end === null || end === undefined);
    let s, e;
    if (step > 0) {
        s = noStart ? 0 : start;
        if (s < 0) { s += len; if (s < 0) s = 0; }
        if (s > len) s = len;
        e = noEnd ? len : end;
        if (e < 0) { e += len; if (e < 0) e = 0; }
        if (e > len) e = len;
    } else {
        // None-случай: сентинел (len-1 / -1) БЕЗ дальнейшей коррекции —
        // коррекция += len в CPython применяется только к явным значениям.
        s = noStart ? len - 1 : start;
        if (!noStart) {
            if (s < 0) { s += len; if (s < 0) s = -1; }
            else if (s >= len) s = len - 1;
        }
        e = noEnd ? -1 : end;
        if (!noEnd) {
            if (e < 0) { e += len; if (e < 0) e = -1; }
            else if (e >= len) e = len - 1;
        }
    }
    const out = [];
    if (step > 0) { for (let k = s; k < e; k += step) out.push(k); }
    else { for (let k = s; k > e; k += step) out.push(k); }
    return out;
}

// ===================== ext: filter =====================

class Expression extends JSONPath {
    constructor(target, op, value) { super(); this.target = target; this.op = op; this.value = value; }
    find(datum) {
        const datumList = this.target.find(DatumInContext.wrap(datum));
        if (!datumList.length) return [];
        if (this.op === null) return datumList;
        const found = [];
        for (const data of datumList) {
            let value = data.value;
            if (typeof this.value === 'number' || typeof this.value === 'boolean') {
                // bool — подкласс int: та же int()-коэрсия
                try { value = pyInt(value); }
                catch (e) {
                    if (e instanceof PyError && e.pyType === 'ValueError') continue;
                    throw e; // TypeError пробрасывается
                }
            }
            if (filterOp(this.op, value, this.value)) found.push(data);
        }
        return found;
    }
    toString() {
        if (this.op === null) return this.target.toString();
        return this.target.toString() + ' ' + this.op + ' ' + pyStr(this.value);
    }
}

function filterOp(op, a, b) {
    switch (op) {
        case '==': case '=': return pyEq(a, b);
        case '!=': return !pyEq(a, b);
        case '<': return pyCmp(a, b) < 0;
        case '<=': return pyCmp(a, b) <= 0;
        case '>': return pyCmp(a, b) > 0;
        case '>=': return pyCmp(a, b) >= 0;
        case '=~': return typeof a === 'string' && pyReSearch(b, a);
        default: throw new PyError('KeyError', op);
    }
}

// Python re.search(pattern, value) — pattern всегда идентификатороподобный
function pyReSearch(pattern, value) {
    try { return new RegExp(pattern).test(value); }
    catch (e) { throw new PyError('re.error', String(e.message || e)); }
}

class Filter extends JSONPath {
    constructor(expressions) { super(); this.expressions = expressions; }
    find(datum) {
        datum = DatumInContext.wrap(datum);
        let v = datum.value;
        if (isDict(v)) v = Object.values(v);
        if (!Array.isArray(v)) return [];
        const out = [];
        for (let i = 0; i < v.length; i++) {
            let all = true;
            for (const expr of this.expressions) {
                if (!expr.find(v[i]).length) { all = false; break; }
            }
            if (all) out.push(new DatumInContext(v[i], new Index(i), datum));
        }
        return out;
    }
    toString() { return '[?' + this.expressions.map(String).join(',') + ']'; }
}

// ===================== ext: iterable =====================

// ============================================================================
// Порт CPython 3.13.3 listobject.c (Timsort).
// Необходим, т.к. Array.sort (стабильный) даёт ДРУГОЙ порядок элементов при
// неконсистентном компараторе (например, отсутствующее поле сортировки
// считается "равным"): count_run в 3.13 разворачивает подпоследовательности
// равных элементов (REVERSE_LAST_NEQ), что меняет итоговый порядок.
// ============================================================================
const MIN_GALLOP = 7;

function reverseSlice(a, start, count) {
    let i = start, j = start + count - 1, t;
    while (i < j) { t = a[i]; a[i] = a[j]; a[j] = t; ++i; --j; }
}

function mergeComputeMinrun(n) {
    let r = 0;
    while (n >= 64) { r |= n & 1; n >>= 1; }
    return n + r;
}

function powerloop(s1, n1, n2, n) {
    let result = 0;
    let a = 2 * s1 + n1;
    let b = a + n1 + n2;
    for (;;) {
        ++result;
        if (a >= n) { a -= n; b -= n; }
        else if (b >= n) break;
        a <<= 1;
        b <<= 1;
    }
    return result;
}

function countRun(a, lo, nremaining, islt) {
    let n = 1;
    for (; n < nremaining; ++n) {
        if (islt(a[lo + n], a[lo + n - 1])) break;
    }
    if (n === nremaining) return n;
    if (n > 1) {
        if (islt(a[lo], a[lo + n - 1])) return n;
        reverseSlice(a, lo, n);
    }
    ++n;
    let neq = 0;
    for (; n < nremaining; ++n) {
        if (islt(a[lo + n], a[lo + n - 1])) {
            // REVERSE_LAST_NEQ
            if (neq) { ++neq; reverseSlice(a, lo + n - neq, neq); neq = 0; }
        } else {
            if (islt(a[lo + n - 1], a[lo + n])) break;
            ++neq;
        }
    }
    // REVERSE_LAST_NEQ
    if (neq) { ++neq; reverseSlice(a, lo + n - neq, neq); neq = 0; }
    reverseSlice(a, lo, n);
    for (; n < nremaining; ++n) {
        if (islt(a[lo + n], a[lo + n - 1])) break;
    }
    return n;
}

function binarysort(a, lo, n, ok, islt) {
    if (!ok) ++ok;
    for (; ok < n; ++ok) {
        const pivot = a[lo + ok];
        let L = 0, R = ok;
        do {
            const M = (L + R) >> 1;
            if (islt(pivot, a[lo + M])) R = M;
            else L = M + 1;
        } while (L < R);
        for (let M = ok; M > L; --M) a[lo + M] = a[lo + M - 1];
        a[lo + L] = pivot;
    }
}

function gallopLeft(key, a, base, n, hint, islt) {
    let lastofs = 0, ofs = 1;
    if (islt(a[base + hint], key)) {
        const maxofs = n - hint;
        while (ofs < maxofs) {
            if (islt(a[base + hint + ofs], key)) { lastofs = ofs; ofs = (ofs << 1) + 1; }
            else break;
        }
        if (ofs > maxofs) ofs = maxofs;
        lastofs += hint; ofs += hint;
    } else {
        const maxofs = hint + 1;
        while (ofs < maxofs) {
            if (islt(a[base + hint - ofs], key)) break;
            lastofs = ofs; ofs = (ofs << 1) + 1;
        }
        if (ofs > maxofs) ofs = maxofs;
        const k = lastofs;
        lastofs = hint - ofs; ofs = hint - k;
    }
    ++lastofs;
    while (lastofs < ofs) {
        const m = lastofs + ((ofs - lastofs) >> 1);
        if (islt(a[base + m], key)) lastofs = m + 1;
        else ofs = m;
    }
    return ofs;
}

function gallopRight(key, a, base, n, hint, islt) {
    let lastofs = 0, ofs = 1;
    if (islt(key, a[base + hint])) {
        const maxofs = hint + 1;
        while (ofs < maxofs) {
            if (islt(key, a[base + hint - ofs])) { lastofs = ofs; ofs = (ofs << 1) + 1; }
            else break;
        }
        if (ofs > maxofs) ofs = maxofs;
        const k = lastofs;
        lastofs = hint - ofs; ofs = hint - k;
    } else {
        const maxofs = n - hint;
        while (ofs < maxofs) {
            if (islt(key, a[base + hint + ofs])) break;
            lastofs = ofs; ofs = (ofs << 1) + 1;
        }
        if (ofs > maxofs) ofs = maxofs;
        lastofs += hint; ofs += hint;
    }
    ++lastofs;
    while (lastofs < ofs) {
        const m = lastofs + ((ofs - lastofs) >> 1);
        if (islt(key, a[base + m])) ofs = m;
        else lastofs = m + 1;
    }
    return ofs;
}

function mergeLo(a, ms, ssaStart, na, ssbStart, nb, islt) {
    const A = a.slice(ssaStart, ssaStart + na);
    let dest = ssaStart, ai = 0, bi = ssbStart;
    a[dest++] = a[bi++]; --nb;
    if (nb === 0) { for (let j = 0; j < na; j++) a[dest++] = A[ai++]; return; }
    if (na === 1) { for (let j = 0; j < nb; j++) a[dest++] = a[bi++]; a[dest] = A[ai]; return; }
    let minGallop = ms.minGallop;
    for (;;) {
        let acount = 0, bcount = 0;
        for (;;) {
            if (islt(a[bi], A[ai])) {
                a[dest++] = a[bi++]; ++bcount; acount = 0; --nb;
                if (nb === 0) { for (let j = 0; j < na; j++) a[dest++] = A[ai++]; ms.minGallop = minGallop; return; }
                if (bcount >= minGallop) break;
            } else {
                a[dest++] = A[ai++]; ++acount; bcount = 0; --na;
                if (na === 1) { for (let j = 0; j < nb; j++) a[dest++] = a[bi++]; a[dest] = A[ai]; ms.minGallop = minGallop; return; }
                if (acount >= minGallop) break;
            }
        }
        ++minGallop;
        let gallopA = 0, gallopB = 0;
        do {
            if (minGallop > 1) --minGallop;
            ms.minGallop = minGallop;
            let k = gallopRight(a[bi], A, ai, na, 0, islt);
            gallopA = k;
            if (k) {
                for (let j = 0; j < k; j++) a[dest++] = A[ai++];
                na -= k;
                if (na === 1) { for (let j = 0; j < nb; j++) a[dest++] = a[bi++]; a[dest] = A[ai]; ms.minGallop = minGallop; return; }
                if (na === 0) { ms.minGallop = minGallop; return; }
            }
            a[dest++] = a[bi++]; --nb;
            if (nb === 0) { for (let j = 0; j < na; j++) a[dest++] = A[ai++]; ms.minGallop = minGallop; return; }
            k = gallopLeft(A[ai], a, bi, nb, 0, islt);
            gallopB = k;
            if (k) {
                for (let j = 0; j < k; j++) a[dest++] = a[bi++];
                nb -= k;
                if (nb === 0) { for (let j = 0; j < na; j++) a[dest++] = A[ai++]; ms.minGallop = minGallop; return; }
            }
            a[dest++] = A[ai++]; --na;
            if (na === 1) { for (let j = 0; j < nb; j++) a[dest++] = a[bi++]; a[dest] = A[ai]; ms.minGallop = minGallop; return; }
        } while (gallopA >= MIN_GALLOP || gallopB >= MIN_GALLOP);
        ++minGallop;
        ms.minGallop = minGallop;
    }
}

function mergeHi(a, ms, ssaStart, na, ssbStart, nb, islt) {
    const B = a.slice(ssbStart, ssbStart + nb);
    let dest = ssbStart + nb - 1;
    let ai = ssaStart + na - 1;
    let bi = nb - 1;
    function copyA() {
        // nb === 1, na > 0: блок A (na эл., заканчивающийся на ai) копируется на позицию,
        // заканчивающуюся на dest; затем единственный оставшийся B ставится перед ним.
        for (let j = 1; j <= na; j++) a[dest - na + j] = a[ai - na + j];
        dest -= na; ai -= na;
        a[dest] = B[bi];
    }
    a[dest--] = a[ai--]; --na;
    if (na === 0) { while (bi >= 0) a[dest--] = B[bi--]; return; }
    if (nb === 1) { copyA(); return; }
    let minGallop = ms.minGallop;
    for (;;) {
        let acount = 0, bcount = 0;
        for (;;) {
            if (islt(B[bi], a[ai])) {
                a[dest--] = a[ai--]; ++acount; bcount = 0; --na;
                if (na === 0) { while (bi >= 0) a[dest--] = B[bi--]; ms.minGallop = minGallop; return; }
                if (acount >= minGallop) break;
            } else {
                a[dest--] = B[bi--]; ++bcount; acount = 0; --nb;
                if (nb === 1) { copyA(); ms.minGallop = minGallop; return; }
                if (bcount >= minGallop) break;
            }
        }
        ++minGallop;
        let gallopA = 0, gallopB = 0;
        do {
            if (minGallop > 1) --minGallop;
            ms.minGallop = minGallop;
            let k = na - gallopRight(B[bi], a, ssaStart, na, na - 1, islt);
            gallopA = k;
            if (k) {
                dest -= k; ai -= k;
                for (let j = 1; j <= k; j++) a[dest + j] = a[ai + j];
                na -= k;
                if (na === 0) { while (bi >= 0) a[dest--] = B[bi--]; ms.minGallop = minGallop; return; }
            }
            a[dest--] = B[bi--]; --nb;
            if (nb === 1) { copyA(); ms.minGallop = minGallop; return; }
            k = nb - gallopLeft(a[ai], B, 0, nb, nb - 1, islt);
            gallopB = k;
            if (k) {
                dest -= k; bi -= k;
                for (let j = 1; j <= k; j++) a[dest + j] = B[bi + j];
                nb -= k;
                if (nb === 1) { copyA(); ms.minGallop = minGallop; return; }
                if (nb === 0) { while (bi >= 0) a[dest--] = B[bi--]; ms.minGallop = minGallop; return; }
            }
            a[dest--] = a[ai--]; --na;
            if (na === 0) { while (bi >= 0) a[dest--] = B[bi--]; ms.minGallop = minGallop; return; }
        } while (gallopA >= MIN_GALLOP || gallopB >= MIN_GALLOP);
        ++minGallop;
        ms.minGallop = minGallop;
    }
}

function mergeAt(ms, a, i, islt) {
    let ssa = ms.pending[i].base, na = ms.pending[i].len;
    const ssb = ms.pending[i + 1].base;
    let nb = ms.pending[i + 1].len;
    ms.pending[i].len = na + nb;
    if (i === ms.n - 3) ms.pending[i + 1] = ms.pending[i + 2];
    ms.n--;
    const k = gallopRight(a[ssb], a, ssa, na, 0, islt);
    ssa += k; na -= k;
    if (na === 0) return;
    nb = gallopLeft(a[ssa + na - 1], a, ssb, nb, nb - 1, islt);
    if (nb === 0) return;
    if (na <= nb) mergeLo(a, ms, ssa, na, ssb, nb, islt);
    else mergeHi(a, ms, ssa, na, ssb, nb, islt);
}

function foundNewRun(ms, a, n2, islt) {
    if (ms.n > 0) {
        const s1 = ms.pending[ms.n - 1].base;
        const n1 = ms.pending[ms.n - 1].len;
        const power = powerloop(s1, n1, n2, ms.listlen);
        while (ms.n > 1 && ms.pending[ms.n - 2].power > power) {
            mergeAt(ms, a, ms.n - 2, islt);
        }
        ms.pending[ms.n - 1].power = power;
    }
}

function mergeForceCollapse(ms, a, islt) {
    while (ms.n > 1) {
        let n = ms.n - 2;
        if (n > 0 && ms.pending[n - 1].len < ms.pending[n + 1].len) --n;
        mergeAt(ms, a, n, islt);
    }
}

// Точная замена list.sort() CPython 3.13: тот же порядок сравнений и перестановок.
function pySort(a, islt) {
    const n = a.length;
    if (n < 2) return;
    const ms = { n: 0, minGallop: MIN_GALLOP, listlen: n, pending: [] };
    const minrun = mergeComputeMinrun(n);
    let lo = 0, nremaining = n;
    do {
        let run = countRun(a, lo, nremaining, islt);
        if (run < minrun) {
            const force = nremaining <= minrun ? nremaining : minrun;
            binarysort(a, lo, force, run, islt);
            run = force;
        }
        foundNewRun(ms, a, run, islt);
        ms.pending[ms.n] = { base: lo, len: run, power: 0 };
        ms.n++;
        lo += run;
        nremaining -= run;
    } while (nremaining);
    mergeForceCollapse(ms, a, islt);
}

class SortedThis extends This {
    constructor(expressions) { super(); this.expressions = expressions || null; }
    compare(left, right) {
        left = DatumInContext.wrap(left);
        right = DatumInContext.wrap(right);
        if (this.expressions) {
            for (const expr of this.expressions) {
                const field = expr[0], reverse = expr[1];
                const lDatum = field.find(left);
                const rDatum = field.find(right);
                if (!lDatum.length || !rDatum.length || lDatum.length > 1 || rDatum.length > 1 ||
                    pyEq(lDatum[0].value, rDatum[0].value)) continue;
                if (pyCmp(lDatum[0].value, rDatum[0].value) < 0) return reverse ? 1 : -1;
                return reverse ? -1 : 1;
            }
        }
        return 0;
    }
    find(datum) {
        if (isDict(datum.value) && this.expressions) return datum;
        if (isDict(datum.value) || Array.isArray(datum.value)) {
            let items;
            if (isDict(datum.value)) items = Object.keys(datum.value);
            else items = datum.value.slice();
            if (this.expressions) {
                const self = this;
                pySort(items, function (x, y) { return self.compare(x, y) < 0; });
            } else {
                pySort(items, function (x, y) { return pyCmp(x, y) < 0; });
            }
            return [DatumInContext.wrap(items)];
        }
        return datum;
    }
    toString() { return '[?' + (this.expressions || '') + ']'; }
}

class Len extends JSONPath {
    find(datum) {
        datum = DatumInContext.wrap(datum);
        let value;
        try { value = pyLen(datum.value); }
        catch (e) {
            if (e instanceof PyError && e.pyType === 'TypeError') return [];
            throw e;
        }
        return [new DatumInContext(value, null, null)];
    }
    toString() { return '`len`'; }
}

class Keys extends JSONPath {
    find(datum) {
        datum = DatumInContext.wrap(datum);
        if (!isDict(datum.value)) return [];
        const keys = Object.keys(datum.value);
        const out = [];
        for (let i = 0; i < keys.length; i++) out.push(new DatumInContext(keys[i], null, null));
        return out;
    }
    toString() { return '`keys`'; }
}

class Path extends JSONPath {
    find(datum) {
        datum = DatumInContext.wrap(datum);
        return [new DatumInContext(datum.path.toString(), datum, this)];
    }
    toString() { return '`path`'; }
}

// ===================== ext: string =====================

// SPLIT-регекс из ext/string.py (EZRegex), порт:
// split(?:\s+)?\((?:\s+)?(?P<quote>(?:(?:'|\"))?)(.+)(?P=quote)(?:\s+)?,(?:\s+)?((?:(?:\-)?\d+|\*))(?:\s+)?,(?:\s+)?((?:\-)?\d+)(?:\s+)?\)
function splitParse(method) {
    const re = /^split(?:\s+)?\((?:\s+)?(('|")?)([\s\S]+)\2(?:\s+)?,(\s+)?((?:-)?\d+|\*)(?:\s+)?,(\s+)?((?:-)?\d+)(?:\s+)?\)$/;
    // Точная жадная семантика Python: (.+) жадный, бэктрекинг ищет последнее вхождение
    const m = /^split(?:\s+)?\((?:\s+)?(('|")?)([\s\S]+)\2(?:\s+)?,(\s+)?((?:-)?\d+|\*)(?:\s+)?,(\s+)?((?:-)?\d+)(?:\s+)?\)$/.exec(method);
    if (!m) throw new PyError('DefinitionInvalid', method + ' is not valid');
    return { chars: m[3], segment: m[6], maxSplit: parseInt(m[8], 10) };
}

class Split extends This {
    constructor(method) {
        super();
        const p = splitParse(method);
        this.chars = p.chars;
        this.segment = p.segment;
        this.maxSplit = p.maxSplit;
        this.method = method;
    }
    find(datum) {
        datum = DatumInContext.wrap(datum);
        try {
            let value;
            if (this.segment === '*') {
                value = pySplit(datum.value, this.chars, this.maxSplit);
            } else {
                value = pySplit(datum.value, this.chars, this.maxSplit)[parseInt(this.segment, 10)];
            }
            return [DatumInContext.wrap(value)];
        } catch (e) {
            return []; // голый except в оригинале
        }
    }
    toString() { return '`' + this.method + '`'; }
}

// Python str.split(sep, maxsplit)
function pySplit(s, sep, maxsplit) {
    if (typeof s !== 'string') throw new PyError('TypeError', 'not a string');
    if (sep === '') throw new PyError('ValueError', 'empty separator');
    let parts = s.split(sep);
    if (maxsplit >= 0 && parts.length > maxsplit + 1) {
        const head = parts.slice(0, maxsplit);
        const tail = parts.slice(maxsplit).join(sep);
        parts = head.concat([tail]);
    }
    return parts;
}

// SUB-регекс Python: sub\(/(.*)/,\s+(.*)\)  — экранированные "(" и "/" после sub
function subParse(method) {
    const m = /^sub\(\/(.*)\/,\s+(.*)\)$/.exec(method);
    if (!m) throw new PyError('DefinitionInvalid', method + ' is not valid');
    return { expr: m[1].trim(), repl: m[2].trim() };
}

class Sub extends This {
    constructor(method) {
        super();
        const p = subParse(method);
        this.expr = p.expr;
        this.repl = p.repl;
        this.method = method;
        try { this.regex = new RegExp(this.expr, 'g'); }
        catch (e) { throw new PyError('re.error', String(e.message || e)); }
    }
    find(datum) {
        datum = DatumInContext.wrap(datum);
        if (typeof datum.value !== 'string')
            throw new PyError('TypeError', 'expected string or bytes-like object');
        const value = datum.value.replace(this.regex, pyReplToJs(this.repl));
        if (value === datum.value) return [];
        return [DatumInContext.wrap(value)];
    }
    toString() { return '`sub(/' + this.expr + '/, ' + this.repl + ')`'; }
}

// Python re.sub template -> JS String.replace template
function pyReplToJs(repl) {
    let out = '';
    for (let i = 0; i < repl.length; i++) {
        const c = repl[i];
        if (c === '$') { out += '$$'; continue; }
        if (c === '\\' && i + 1 < repl.length) {
            const d = repl[i + 1];
            if (d >= '0' && d <= '9') { out += '$' + d; i++; continue; }
            if (d === 'n') { out += '\n'; i++; continue; }
            if (d === 't') { out += '\t'; i++; continue; }
            if (d === 'r') { out += '\r'; i++; continue; }
            if (d === '\\') { out += '\\'; i++; continue; }
            out += d; i++; continue;
        }
        out += c;
    }
    return out;
}

class Str extends This {
    constructor(method) { super(); this.method = method; }
    find(datum) {
        datum = DatumInContext.wrap(datum);
        return [DatumInContext.wrap(pyStr(datum.value))];
    }
    toString() { return '`str()`'; }
}

// ===================== ext: arithmetic =====================

function pyAdd(a, b) {
    const an = typeof a === 'boolean' ? (a ? 1 : 0) : a;
    const bn = typeof b === 'boolean' ? (b ? 1 : 0) : b;
    if (typeof an === 'number' && typeof bn === 'number') return an + bn;
    if (typeof a === 'string' && typeof b === 'string') return a + b;
    if (Array.isArray(a) && Array.isArray(b)) return a.concat(b);
    throw new PyError('TypeError', "unsupported operand type(s) for +: '" + pyTypeName(a) + "' and '" + pyTypeName(b) + "'");
}
function pySub(a, b) {
    const an = typeof a === 'boolean' ? (a ? 1 : 0) : a;
    const bn = typeof b === 'boolean' ? (b ? 1 : 0) : b;
    if (typeof an === 'number' && typeof bn === 'number') return an - bn;
    throw new PyError('TypeError', "unsupported operand type(s) for -: '" + pyTypeName(a) + "' and '" + pyTypeName(b) + "'");
}
function pyMul(a, b) {
    const an = typeof a === 'boolean' ? (a ? 1 : 0) : a;
    const bn = typeof b === 'boolean' ? (b ? 1 : 0) : b;
    if (typeof an === 'number' && typeof bn === 'number') return an * bn;
    // str * int (в любую сторону) — повторение строки
    let s = null, num = null;
    if (typeof a === 'string' && typeof bn === 'number' && Number.isInteger(bn)) { s = a; num = bn; }
    else if (typeof b === 'string' && typeof an === 'number' && Number.isInteger(an)) { s = b; num = an; }
    if (s !== null) { if (num <= 0) return ''; let r = ''; for (let k = 0; k < num; k++) r += s; return r; }
    throw new PyError('TypeError', "can't multiply sequence by non-int of type '" +
        (typeof a === 'string' ? pyTypeName(b) : pyTypeName(b)) + "'");
}
function pyDiv(a, b) {
    const an = typeof a === 'boolean' ? (a ? 1 : 0) : a;
    const bn = typeof b === 'boolean' ? (b ? 1 : 0) : b;
    if (typeof an === 'number' && typeof bn === 'number') {
        if (bn === 0) throw new PyError('ZeroDivisionError', 'division by zero');
        return an / bn;
    }
    throw new PyError('TypeError', "unsupported operand type(s) for /: '" + pyTypeName(a) + "' and '" + pyTypeName(b) + "'");
}

const ARITH_OPS = { '+': pyAdd, '-': pySub, '*': pyMul, '/': pyDiv };

class Operation extends JSONPath {
    constructor(left, op, right) { super(); this.left = left; this.op = op; this.right = right; }
    find(datum) {
        const fn = ARITH_OPS[this.op];
        const result = [];
        const leftIsPath = this.left instanceof JSONPath;
        const rightIsPath = this.right instanceof JSONPath;
        try {
            if (leftIsPath && rightIsPath) {
                const left = this.left.find(datum);
                const right = this.right.find(datum);
                if (left.length && right.length && left.length === right.length) {
                    for (let k = 0; k < left.length; k++) result.push(fn(left[k].value, right[k].value));
                } else {
                    return [];
                }
            } else if (leftIsPath) {
                for (const l of this.left.find(datum)) result.push(fn(l.value, this.right));
            } else if (rightIsPath) {
                for (const r of this.right.find(datum)) result.push(fn(this.left, r.value));
            } else {
                result.push(fn(this.left, this.right));
            }
        } catch (e) {
            if (e instanceof PyError && e.pyType === 'TypeError') return [];
            throw e;
        }
        return result.map(function (r) { return DatumInContext.wrap(r); });
    }
    toString() { return String(this.left) + this.op + String(this.right); }
}

// ===================== Парсер (рекурсивный спуск с приоритетами PLY) =====================
// Приоритеты PLY (ниже = слабее): +,- < *,/ < ',' < .. < . < | < & < where < wherenot < ID

class RawVal {
    constructor(value) { this.value = value; }
}

function opOperand(x) {
    // p_jsonpath_operator_jsonpath: одиночное Fields -> сырая строка
    if (x instanceof Fields && x.fields.length === 1) return x.fields[0];
    return x;
}

class Parser {
    constructor(tokens) { this.toks = tokens; this.p = 0; }
    peek(k) { return this.toks[this.p + (k || 0)] || null; }
    next() { const t = this.peek(); if (t) this.p++; return t; }
    at(type) { const t = this.peek(); return t && t.type === type ? t : null; }
    expect(type) { const t = this.at(type); if (!t) this.err(); this.p++; return t; }
    err() {
        const t = this.peek();
        if (!t) throw new PyError('JsonPathParserError', 'Parse error near the end of string!');
        throw new PyError('JsonPathParserError',
            'Parse error at ' + t.lineno + ':' + t.col + ' near token ' + t.value + ' (' + t.type + ')');
    }
    errAt(t) {
        throw new PyError('JsonPathParserError',
            'Parse error at ' + t.lineno + ':' + t.col + ' near token ' + t.value + ' (' + t.type + ')');
    }

    parse() {
        const node = this.parseAdd();
        if (this.peek()) this.err();
        return node;
    }

    parseAdd() {
        let left = this.parseMul();
        while (this.at('+') || this.at('-')) {
            const op = this.next().type;
            const right = this.parseArithRight();
            left = new Operation(opOperand(left), op, right);
        }
        return left;
    }

    parseArithRight() {
        const t = this.peek();
        // правила jsonpath operator NUMBER/FLOAT: сырой операнд
        if (t && (t.type === 'NUMBER' || t.type === 'FLOAT')) { this.next(); return t.value; }
        return opOperand(this.parseMul());
    }

    parseMul() {
        let left = this.parseDesc();
        while (this.at('*')) {
            this.next();
            const right = this.parseArithRight();
            left = new Operation(opOperand(left), '*', right);
        }
        return left;
    }

    parseDesc() {
        let left = this.parseDot();
        while (this.at('DOUBLEDOT')) {
            this.next();
            const right = this.parseDot();
            left = new Descendants(left, right);
        }
        return left;
    }

    parseDot() {
        let left = this.parseUnion();
        while (this.at('.')) {
            this.next();
            const right = this.parseUnion();
            left = new Child(left, right);
        }
        return left;
    }

    parseUnion() {
        let left = this.parseIntersect();
        while (this.at('|')) {
            this.next();
            const right = this.parseIntersect();
            left = new Union(left, right);
        }
        return left;
    }

    parseIntersect() {
        let left = this.parseWhere();
        while (this.at('&')) {
            this.next();
            const right = this.parseWhere();
            left = new Intersect(left, right);
        }
        return left;
    }

    parseWhere() {
        let left = this.parsePostfix();
        while (this.at('WHERE') || this.at('WHERENOT')) {
            const t = this.next();
            const right = this.parsePostfix();
            left = t.type === 'WHERE' ? new Where(left, right) : new WhereNot(left, right);
        }
        return left;
    }

    parsePostfix() {
        let node = this.parsePrimary();
        while (this.at('[')) {
            this.next();
            node = this.parseBracket(node);
        }
        return node;
    }

    parsePrimary() {
        const t = this.peek();
        if (!t) this.err();
        switch (t.type) {
            case '$': this.next(); return new Root();
            case '@': this.next(); return new This();
            case '(': {
                this.next();
                const inner = this.parseAdd();
                this.expect(')');
                return inner;
            }
            case 'NAMED_OPERATOR': {
                this.next();
                // LALR: редукция jsonpath : NAMED_OPERATOR имеет действия только для
                // токенов из FOLLOW(jsonpath); иначе синтаксическая ошибка на этом
                // токене ДО вызова обработчика именованного оператора.
                const nxt = this.peek();
                const FOLLOW_JSONPATH = {
                    '.': 1, DOUBLEDOT: 1, '[': 1, ']': 1, '|': 1, '&': 1, ',': 1,
                    ':': 1, ')': 1, WHERE: 1, WHERENOT: 1, '+': 1, '-': 1, '*': 1,
                    FILTER_OP: 1, SORT_DIRECTION: 1
                };
                if (nxt && !FOLLOW_JSONPATH[nxt.type]) this.errAt(nxt);
                return this.makeNamedOperator(t);
            }
            case 'ID': {
                this.next();
                const fields = [t.value];
                this.parseFieldsComma(fields);
                return new Fields(fields);
            }
            case '*': this.next(); return new Fields(['*']);
            case 'NUMBER': case 'FLOAT': {
                // сырые арифметические правила: NUMBER/FLOAT operator ...
                const nxt = this.peek(1);
                if (nxt && (nxt.type === '+' || nxt.type === '-' || nxt.type === '*')) {
                    this.next();
                    const op = this.next().type;
                    let right;
                    const rt = this.peek();
                    if (rt && (rt.type === 'NUMBER' || rt.type === 'FLOAT')) { this.next(); right = rt.value; }
                    else right = opOperand(this.parseAdd());
                    return new Operation(t.value, op, right);
                }
                if (t.type === 'NUMBER') { this.next(); return new Fields([String(t.value)], true); }
                this.errAt(t); // голый FLOAT вне арифметики — ошибка
                break;
            }
            case '[': {
                this.next();
                return this.parseBracket(null);
            }
            default: this.err();
        }
    }

    parseFieldsComma(fields) {
        while (this.at(',')) {
            this.next();
            const t2 = this.expect('ID');
            fields.push(t2.value);
        }
    }

    // содержимое '[...]' ; prev === null -> только idx/slice/fields (без filter/sort)
    parseBracket(prev) {
        const t = this.peek();
        if (!t) this.err();
        if (t.type === '?') {
            if (prev === null) this.err();
            this.next();
            const exprs = this.parseFilterExpressions();
            this.expect(']');
            return new Child(prev, new Filter(exprs));
        }
        if (t.type === 'SORT_DIRECTION') {
            if (prev === null) this.err();
            const sorts = [];
            while (this.at('SORT_DIRECTION')) {
                const sd = this.next();
                const jp = this.parseAdd();
                sorts.push([jp, sd.value !== '/']);
            }
            this.expect(']');
            return new Child(prev, new SortedThis(sorts));
        }
        if (t.type === '*') {
            this.next();
            this.expect(']');
            return prev === null ? new Slice(null, null, null) : new Child(prev, new Slice(null, null, null));
        }
        if (t.type === 'NUMBER') {
            const nxt = this.peek(1);
            if (nxt && nxt.type === ']') {
                this.next(); this.next();
                const idx = new Index(t.value);
                return prev === null ? idx : new Child(prev, idx);
            }
            if (nxt && nxt.type === ':') {
                const sl = this.parseSlice();
                return prev === null ? sl : new Child(prev, sl);
            }
            this.errAt(nxt || t);
        }
        if (t.type === ':') {
            const sl = this.parseSlice();
            return prev === null ? sl : new Child(prev, sl);
        }
        if (t.type === 'ID') {
            this.next();
            const fields = [t.value];
            this.parseFieldsComma(fields);
            this.expect(']');
            const f = new Fields(fields);
            return prev === null ? f : new Child(prev, f);
        }
        this.err();
    }

    parseSlice() {
        // maybe_int ':' maybe_int [':' maybe_int]
        let start = null, end = null, step = null;
        if (this.at('NUMBER')) start = this.next().value;
        this.expect(':');
        if (this.at('NUMBER')) end = this.next().value;
        if (this.at(':')) {
            this.next();
            if (this.at('NUMBER')) step = this.next().value;
        }
        this.expect(']');
        return new Slice(start, end, step);
    }

    // expressions : expression | expressions '&' expressions | '(' expressions ')'
    // '&' конкатенирует списки выражений (плоско), поэтому единица разбора
    // возвращает МАССИВ выражений, а не одно выражение.
    parseFilterExpressions() {
        const exprs = [];
        for (const e of this.parseFilterUnit()) exprs.push(e);
        while (this.at('&')) {
            this.next();
            for (const e of this.parseFilterUnit()) exprs.push(e);
        }
        return exprs;
    }

    // Единица разбора: expression или '(' expressions ')'.
    // Возвращает массив выражений (скобочная группа может дать несколько).
    parseFilterUnit() {
        const t = this.peek();
        if (t && t.type === '(') {
            const save = this.p;
            this.next();
            // Как LALR: сначала пытаемся разобрать '(' jsonpath ')' [FILTER_OP literal].
            try {
                const target = this.parseAdd();
                const close = this.peek();
                if (!(close && close.type === ')')) throw this.errAt(close || t);
                this.next();
                const opTok = this.peek();
                if (opTok && opTok.type === 'FILTER_OP') {
                    this.next();
                    const value = this.parseFilterLiteral();
                    return [new Expression(target, opTok.value, value)];
                }
                // '(' jsonpath ')' — выражение-существование
                return [new Expression(target, null, null)];
            } catch (e) {
                if (!(e instanceof PyError) ||
                    (e.pyType !== 'JsonPathParserError' && e.pyType !== 'JsonPathLexerError')) throw e;
                this.p = save; // бэктрек: интерпретируем как '(' expressions ')'
                this.next();
                const inner = this.parseFilterExpressions();
                this.expect(')');
                return inner;
            }
        }
        const target = this.parseAdd();
        const opTok = this.peek();
        if (opTok && opTok.type === 'FILTER_OP') {
            this.next();
            const value = this.parseFilterLiteral();
            return [new Expression(target, opTok.value, value)];
        }
        return [new Expression(target, null, null)];
    }

    parseFilterLiteral() {
        const t = this.peek();
        if (t && (t.type === 'ID' || t.type === 'NUMBER' || t.type === 'FLOAT' || t.type === 'BOOL')) {
            this.next();
            return t.value;
        }
        this.err();
    }

    makeNamedOperator(t) {
        const name = t.value;
        if (name === 'len') return new Len();
        if (name === 'keys') return new Keys();
        if (name === 'path') return new Path();
        if (name === 'sorted') return new SortedThis(null);
        if (name.indexOf('split(') === 0) return new Split(name);
        if (name.indexOf('sub(') === 0) return new Sub(name);
        if (name.indexOf('str(') === 0) {
            if (name !== 'str()') throw new PyError('DefinitionInvalid', name + ' is not valid');
            return new Str(name);
        }
        if (name === 'this') return new This();
        if (name === 'parent') return new Parent();
        throw new PyError('JsonPathParserError',
            'Unknown named operator `' + name + '` at ' + t.lineno + ':' + t.col);
    }
}

// ===================== Публичный API =====================

function parse(path) {
    const tokens = lex(path);
    return new Parser(tokens).parse();
}

function find(path, data) {
    return parse(path).find(data).map(function (m) { return m.value; });
}

function findMatches(path, data) {
    return parse(path).find(data);
}

// ============================================================================
// SAI-конвейер извлечения (порт supportai-actions response_extractor.py):
// префиксы операций all# / keys# / keep_null# / sum# перед JSONPath.
// ============================================================================
const SAI_SPLIT_REG = /\[.*[:*].*\]/;

function saiRsplit(q) {
    if (q.indexOf('..') !== -1 || q.indexOf('.*') !== -1 || q.indexOf('@') !== -1 ||
        !(q.indexOf('*') !== -1 || q.indexOf(':') !== -1)) return [null, null];
    const parts = q.split(SAI_SPLIT_REG);
    const item = parts[parts.length - 1];
    const rest = parts.slice(0, -1);
    if (rest.length === 0 || item === '') return [null, null];
    return [q.slice(0, q.length - item.length), '$' + item];
}

function saiNulls(response, query) {
    const r = saiRsplit(query);
    const listPart = r[0], itemPart = r[1];
    if (!listPart || !itemPart) return [];
    const objects = find(listPart, response);
    const out = [];
    for (const o of objects) {
        const ms = find(itemPart, o);
        out.push(ms.length ? ms[0] : null);
    }
    return out;
}

function saiValues(response, query, operation) {
    if (operation.indexOf('keys') !== -1) {
        return findMatches(query, response).map(function (m) {
            if (!m.path || !m.path.fields) {
                throw new PyError('AttributeError',
                    "'" + (m.path ? m.path.constructor.name : 'NoneType') +
                    "' object has no attribute 'fields'");
            }
            return String(m.path.fields[0]);
        });
    }
    let values = [];
    if (operation.indexOf('keep_null') !== -1) {
        values = saiNulls(response, query);
    }
    if (!values.length) {
        return find(query, response);
    }
    return values;
}

function pySum(v) {
    let acc = 0;
    for (const e of v) acc = pyAdd(acc, e);
    return acc;
}

function saiPerform(arr, operation) {
    let v = arr;
    if (operation.indexOf('sum') === -1 && operation.indexOf('all') === -1) {
        v = arr.length ? arr[0] : null;
    }
    if (Array.isArray(v)) {
        if (operation.indexOf('keep_null') !== -1) {
            v = v.map(function (e) { return e === null ? '' : e; });
        } else {
            v = v.filter(function (e) { return e !== null; });
        }
    }
    if (operation.indexOf('sum') !== -1) return pySum(v);
    return v;
}

// Полный SAI-конвейер: "all#$.a[*].b" -> значение фичи как в Processium.
function saiExtract(response, extractQuery) {
    let op = '', query = extractQuery;
    const h = extractQuery.indexOf('#');
    if (h !== -1) { op = extractQuery.slice(0, h); query = extractQuery.slice(h + 1); }
    const vals = saiValues(response, query, op);
    return saiPerform(vals, op);
}

const SaiJsonPath = {
    parse: parse,
    find: find,
    findMatches: findMatches,
    saiExtract: saiExtract,
    saiValues: saiValues,
    PyError: PyError,
    pyStr: pyStr,
    pyRepr: pyRepr,
    pyTruthy: pyTruthy,
    lex: lex,
    DatumInContext: DatumInContext,
    Root: Root, This: This, Child: Child, Parent: Parent, Where: Where, WhereNot: WhereNot,
    Descendants: Descendants, Union: Union, Intersect: Intersect, Fields: Fields,
    Index: Index, Slice: Slice, Expression: Expression, Filter: Filter,
    SortedThis: SortedThis, Len: Len, Keys: Keys, Path: Path,
    Split: Split, Sub: Sub, Str: Str, Operation: Operation,
};

if (typeof module !== 'undefined' && module.exports) module.exports = SaiJsonPath;
global.SaiJsonPath = SaiJsonPath;

})(typeof window !== 'undefined' ? window : this);
