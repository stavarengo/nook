export const DATABASE_API_VERSION = 1;
// Codec v1 encodes booleans, strings, numbers, and an "absent" marker for
// optional fields. Numbers and the absent marker were added later with new tag
// bytes; the bytes for booleans and strings never changed and keys are only
// compared, never decoded, so existing v1 keys stay valid and the version did
// not need to change. See index-key.ts for the byte layout.
export const INDEX_CODEC_VERSION = 1;
export const BUILTIN_CREATION_INDEX = "by_creation";
export const MAX_INDEX_KEY_BYTES = 2048;
const namePattern = /^[A-Za-z][A-Za-z0-9_]*$/;
const FIELD_KINDS = new Set(["boolean", "id", "number", "string", "userId"]);
export type ScalarValue = string | boolean | number;
export type FieldKind = "string" | "boolean" | "id" | "userId" | "number";
export type Field<T = ScalarValue, THasDefault extends boolean = boolean, TOptional extends boolean = boolean> = {
    kind: FieldKind;
    defaultValue?: T;
    optionalValue?: true;
    refTable?: string;
    default(value: T): Field<T, true, TOptional>;
    optional(): Field<T, THasDefault, true>;
    readonly __hasDefault?: THasDefault;
    readonly __optional?: TOptional;
};
export type AnyField = {
    kind: FieldKind;
    defaultValue?: unknown;
    optionalValue?: true;
    refTable?: string;
    default(value: never): Field<ScalarValue, true>;
    optional(): Field<ScalarValue, boolean, true>;
    readonly __hasDefault?: boolean;
    readonly __optional?: boolean;
};
export type FieldType<TField> = TField extends Field<infer TValue, boolean, boolean> ? TValue : ScalarValue;
export type FieldHasDefault<TField> = TField extends {
    readonly __hasDefault?: infer THasDefault;
} ? [THasDefault] extends [true] ? true : false : false;
export type FieldIsOptional<TField> = TField extends {
    readonly __optional?: infer TOptional;
} ? [TOptional] extends [true] ? true : false : false;
type FieldMayBeAbsent<TField> = FieldIsOptional<TField> extends true ? FieldHasDefault<TField> extends true ? false : true : false;
type FieldRequiredOnInsert<TField> = FieldHasDefault<TField> extends true ? false : FieldIsOptional<TField> extends true ? false : true;
type Simplify<T> = {
    [K in keyof T]: T[K];
} & {};
export type TableColumns<TTable> = TTable extends {
    fields: infer TFields;
} ? Simplify<{
    [K in keyof TFields as FieldMayBeAbsent<TFields[K]> extends true ? never : K]: FieldType<TFields[K]>;
} & {
    [K in keyof TFields as FieldMayBeAbsent<TFields[K]> extends true ? K : never]?: FieldType<TFields[K]>;
}> : Record<string, ScalarValue>;
export type InsertColumns<TTable> = TTable extends {
    fields: infer TFields;
} ? Simplify<{
    [K in keyof TFields as FieldRequiredOnInsert<TFields[K]> extends true ? K : never]: FieldType<TFields[K]>;
} & {
    [K in keyof TFields as FieldRequiredOnInsert<TFields[K]> extends true ? never : K]?: FieldType<TFields[K]> | (FieldIsOptional<TFields[K]> extends true ? null : never);
}> : Record<string, ScalarValue>;
export type IndexDefinition = {
    fields: string[];
    name: string;
};
export type TableDefinition<TFields extends Record<string, AnyField> = Record<string, AnyField>> = {
    kind: "table";
    fields: TFields;
    indexes: IndexDefinition[];
    index(name: string, fields: string[]): TableDefinition<TFields>;
};
export type Schema = Record<string, TableDefinition>;
export type SerializedField = {
    defaultValue?: unknown;
    kind: FieldKind;
    optional?: true;
    refTable?: string;
};
export type SerializedTable = {
    fields: Record<string, SerializedField>;
    indexes: IndexDefinition[];
    kind: "table";
};
export type SerializedSchema = Record<string, SerializedTable>;
export type DatabaseManifest = {
    apiVersion: typeof DATABASE_API_VERSION;
    indexCodecVersion: typeof INDEX_CODEC_VERSION;
    schema: SerializedSchema;
    schemaHash: string;
};
/** Row fields Nook stamps itself; app code cannot set or update them. */
export const METADATA_FIELDS: ReadonlySet<string> = new Set(["id", "createdAt", "updatedAt"]);
export function isFieldKind(value: unknown): value is FieldKind {
    return typeof value === "string" && FIELD_KINDS.has(value);
}
function assertName(kind: string, name: string): void {
    if (!namePattern.test(name)) {
        throw new Error(`${kind} name "${name}" must start with a letter and contain only letters, numbers, and underscores.`);
    }
}
function createField<T extends ScalarValue>(kind: FieldKind, extra: Pick<Field<T>, "refTable"> = {}): Field<T, false, false> {
    return {
        kind,
        ...extra,
        default(this: Field<T>, value: T) {
            // `THasDefault` is a phantom type parameter with no runtime witness; the
            // returned object is structurally identical, only its static type records
            // that a default is present so INSERT can treat the column as optional.
            return {
                ...this,
                defaultValue: value
            } as Field<T, true, false>;
        },
        optional(this: Field<T>) {
            return {
                ...this,
                optionalValue: true
            } as Field<T, false, true>;
        }
    };
}
export function string(): Field<string, false, false> {
    return createField("string");
}
export function boolean(): Field<boolean, false, false> {
    return createField("boolean");
}
// A finite float64. NaN and Infinity are rejected on insert because JSON
// cannot carry them.
export function number(): Field<number, false, false> {
    return createField("number");
}
export function id<TTable extends string>(tableName: TTable): Field<string, false, false> {
    assertName("Referenced table", tableName);
    return createField("id", { refTable: tableName });
}
// User references follow a guest to their account after a verified upgrade.
export function userId(): Field<string, false, false> {
    return createField("userId");
}
export function table<TFields extends Record<string, AnyField>>(fields: TFields): TableDefinition<TFields> {
    for (const fieldName of Object.keys(fields)) {
        assertName("Field", fieldName);
        if (METADATA_FIELDS.has(fieldName)) {
            throw new Error(`Field name "${fieldName}" is reserved for Nook metadata.`);
        }
    }
    const definition: TableDefinition<TFields> = {
        fields,
        indexes: [],
        kind: "table",
        index(name, indexFields) {
            assertName("Index", name);
            if (name === BUILTIN_CREATION_INDEX) {
                throw new Error(`Index name "${BUILTIN_CREATION_INDEX}" is reserved by Nook.`);
            }
            if (!Array.isArray(indexFields) || indexFields.length === 0) {
                throw new Error(`Index ${name} must declare at least one field.`);
            }
            if (this.indexes.some((index) => index.name === name)) {
                throw new Error(`Duplicate index name: ${name}`);
            }
            const seen = new Set<string>();
            for (const fieldName of indexFields) {
                if (seen.has(fieldName)) {
                    throw new Error(`Index ${name} repeats field ${fieldName}.`);
                }
                seen.add(fieldName);
                if (!Object.prototype.hasOwnProperty.call(this.fields, fieldName) && !METADATA_FIELDS.has(fieldName)) {
                    throw new Error(`Index ${name} references unknown field ${fieldName}.`);
                }
            }
            return {
                ...this,
                indexes: [...this.indexes, { fields: [...indexFields], name }]
            };
        }
    };
    return definition;
}
export function serializeSchema(schema: Schema | undefined): SerializedSchema {
    const serialized: SerializedSchema = {};
    for (const [tableName, definition] of Object.entries(schema ?? {})) {
        assertName("Table", tableName);
        if (definition?.kind !== "table") {
            throw new Error(`Invalid table definition for ${tableName}.`);
        }
        if (!definition.fields || typeof definition.fields !== "object" || Array.isArray(definition.fields)) {
            throw new Error(`Invalid fields definition for ${tableName}.`);
        }
        const fields: Record<string, SerializedField> = {};
        for (const [fieldName, field] of Object.entries(definition.fields)) {
            assertName("Field", fieldName);
            if (METADATA_FIELDS.has(fieldName)) {
                throw new Error(`Field name "${fieldName}" is reserved for Nook metadata.`);
            }
            if (!field || !isFieldKind(field.kind)) {
                throw new Error(`Unsupported field kind for ${tableName}.${fieldName}: ${String(field?.kind)}`);
            }
            if (field.kind === "id" && !field.refTable) {
                throw new Error(`ID field ${tableName}.${fieldName} must reference a table.`);
            }
            if (field.kind === "id") {
                assertName("Referenced table", field.refTable!);
            }
            if (field.kind === "userId" && field.refTable !== undefined) {
                throw new Error(`User reference ${tableName}.${fieldName} cannot reference a table.`);
            }
            fields[fieldName] = {
                ...(Object.prototype.hasOwnProperty.call(field, "defaultValue") ? { defaultValue: field.defaultValue } : {}),
                kind: field.kind,
                ...(field.optionalValue === true ? { optional: true } : {}),
                ...(field.refTable ? { refTable: field.refTable } : {})
            };
            if (Object.prototype.hasOwnProperty.call(field, "defaultValue")) {
                validateScalar({ kind: field.kind }, field.defaultValue, `${tableName}.${fieldName} default`);
            }
        }
        if (!Array.isArray(definition.indexes)) {
            throw new Error(`Indexes for ${tableName} must be an array.`);
        }
        const indexes = definition.indexes;
        const names = new Set<string>();
        for (const index of indexes) {
            if (!index || typeof index.name !== "string") {
                throw new Error(`Invalid index definition on ${tableName}.`);
            }
            assertName("Index", index.name);
            if (index.name === BUILTIN_CREATION_INDEX) {
                throw new Error(`Index name "${BUILTIN_CREATION_INDEX}" is reserved by Nook.`);
            }
            if (!Array.isArray(index.fields) || index.fields.length === 0) {
                throw new Error(`Index ${tableName}.${index.name} must declare at least one field.`);
            }
            if (names.has(index.name)) {
                throw new Error(`Duplicate index name on ${tableName}: ${index.name}`);
            }
            names.add(index.name);
            const seenFields = new Set<string>();
            for (const fieldName of index.fields) {
                if (typeof fieldName !== "string") {
                    throw new Error(`Index ${tableName}.${index.name} contains an invalid field name.`);
                }
                assertName("Index field", fieldName);
                if (seenFields.has(fieldName)) {
                    throw new Error(`Index ${tableName}.${index.name} repeats field ${fieldName}.`);
                }
                seenFields.add(fieldName);
                if (!Object.prototype.hasOwnProperty.call(fields, fieldName) && !METADATA_FIELDS.has(fieldName)) {
                    throw new Error(`Index ${tableName}.${index.name} references unknown field ${fieldName}.`);
                }
            }
        }
        serialized[tableName] = {
            fields,
            indexes: indexes.map((index) => ({ fields: [...index.fields], name: index.name })),
            kind: "table"
        };
    }
    for (const [tableName, definition] of Object.entries(serialized)) {
        for (const [fieldName, field] of Object.entries(definition.fields)) {
            if (field.kind === "id" && field.refTable && !serialized[field.refTable]) {
                throw new Error(`ID field ${tableName}.${fieldName} references unknown table ${field.refTable}.`);
            }
        }
    }
    return serialized;
}
export function fullIndexFields(index: IndexDefinition): string[] {
    const fields = [...index.fields];
    if (!fields.includes("createdAt")) {
        fields.push("createdAt");
    }
    if (!fields.includes("id")) {
        fields.push("id");
    }
    return fields;
}
export function indexesForTable(tableDefinition: SerializedTable): IndexDefinition[] {
    return [
        { fields: [], name: BUILTIN_CREATION_INDEX },
        ...(tableDefinition.indexes ?? []).map((index) => ({ fields: [...index.fields], name: index.name }))
    ];
}
export function indexForTable(tableDefinition: SerializedTable, indexName: string): IndexDefinition | null {
    return indexesForTable(tableDefinition).find((index) => index.name === indexName) ?? null;
}
export function fieldForTable(tableDefinition: SerializedTable, fieldName: string): SerializedField | null {
    if (fieldName === "id" || fieldName === "createdAt" || fieldName === "updatedAt") {
        return { kind: "string" };
    }
    return Object.prototype.hasOwnProperty.call(tableDefinition.fields, fieldName)
        ? tableDefinition.fields[fieldName]
        : null;
}
export function validateDatabaseString(value: string, path: string): void {
    for (let index = 0; index < value.length; index += 1) {
        const codeUnit = value.charCodeAt(index);
        if (codeUnit === 0) {
            throw new Error(`Value for ${path} cannot contain a NUL character.`);
        }
        if (codeUnit >= 0xd800 && codeUnit <= 0xdbff) {
            const next = value.charCodeAt(index + 1);
            if (!Number.isInteger(next) || next < 0xdc00 || next > 0xdfff) {
                throw new Error(`Value for ${path} cannot contain an unpaired UTF-16 surrogate.`);
            }
            index += 1;
            continue;
        }
        if (codeUnit >= 0xdc00 && codeUnit <= 0xdfff) {
            throw new Error(`Value for ${path} cannot contain an unpaired UTF-16 surrogate.`);
        }
    }
}
// Validates one present value against its field kind. Absence is handled by
// `validateFieldValue`, so `undefined` is always an error here.
export function validateScalar(field: Pick<SerializedField, "kind">, value: unknown, path: string): asserts value is ScalarValue {
    if (value === undefined) {
        throw new Error(`Missing value for ${path}`);
    }
    if ((field.kind === "string" || field.kind === "id" || field.kind === "userId") && typeof value !== "string") {
        throw new Error(`Expected ${path} to be a string.`);
    }
    if ((field.kind === "string" || field.kind === "id" || field.kind === "userId") && typeof value === "string") {
        validateDatabaseString(value, path);
        if (field.kind === "userId" && value.length === 0) {
            throw new Error(`Expected ${path} to be a non-empty user ID.`);
        }
    }
    if (field.kind === "boolean" && typeof value !== "boolean") {
        throw new Error(`Expected ${path} to be a boolean.`);
    }
    if (field.kind === "number") {
        if (typeof value !== "number") {
            throw new Error(`Expected ${path} to be a number.`);
        }
        if (!Number.isFinite(value)) {
            throw new Error(`Expected ${path} to be a finite number. NaN and Infinity cannot be stored.`);
        }
    }
}
// Validates a value that may be absent. `undefined` is allowed only for an
// optional field. Callers resolve defaults before calling this.
export function validateFieldValue(field: SerializedField, value: unknown, path: string): asserts value is ScalarValue | undefined {
    if (value === undefined && field.optional === true) {
        return;
    }
    validateScalar(field, value, path);
}
// Resolves the value a row carries for a field: the stored value, else the
// field default, else `undefined` for an optional field.
export function resolveFieldValue(field: SerializedField, row: Record<string, unknown>, fieldName: string): unknown {
    const stored = row[fieldName];
    if (stored !== undefined) {
        return stored;
    }
    return Object.prototype.hasOwnProperty.call(field, "defaultValue") ? field.defaultValue : undefined;
}
// The value an index key uses for one field. Optional fields without a value
// yield `undefined`, which `encodeIndexTuple` encodes as the "absent" marker
// that sorts before every present value.
export function valueForRowField(tableName: string, table: SerializedTable, row: Record<string, unknown>, fieldName: string): ScalarValue | undefined {
    const field = fieldForTable(table, fieldName);
    if (!field) {
        throw new Error(`Unknown field ${tableName}.${fieldName}.`);
    }
    const value = resolveFieldValue(field, row, fieldName);
    validateFieldValue(field, value, `${tableName}.${fieldName}`);
    return value;
}
// Fills defaults into a stored row before it is returned to app code. Optional
// fields without a value stay absent (the key is deleted, not set to undefined),
// so the row survives a JSON round-trip unchanged.
export function materializeRowDefaults<T extends Record<string, unknown>>(tableName: string, table: SerializedTable, row: T): T {
    const materialized: Record<string, unknown> = { ...row };
    for (const [fieldName, field] of Object.entries(table.fields)) {
        const value = resolveFieldValue(field, materialized, fieldName);
        validateFieldValue(field, value, `${tableName}.${fieldName}`);
        if (value === undefined) {
            delete materialized[fieldName];
        }
        else {
            materialized[fieldName] = value;
        }
    }
    return materialized as T;
}
