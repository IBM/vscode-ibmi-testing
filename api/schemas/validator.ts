import { Validator, ValidatorResult } from "jsonschema";
import testingLocalSchema from "./testing.local.json";
import testingIfsSchema from "./testing.ifs.json";
import testingQsysSchema from "./testing.qsys.json";

export enum SchemaId {
    testingLocal = '/testingLocal',
    testingIfs = '/testingIfs',
    testingQsys = '/testingQsys'
}

export class SchemaValidator {
    private static validator: Validator;

    public static initialize() {
        this.validator = new Validator();
        const testingLocal = { ...testingLocalSchema, id: SchemaId.testingLocal };
        this.validator.addSchema(testingLocal);
        const testingIfs = { ...testingIfsSchema, id: SchemaId.testingIfs };
        this.validator.addSchema(testingIfs);
        const testingQsys = { ...testingQsysSchema, id: SchemaId.testingQsys };
        this.validator.addSchema(testingQsys);
    }

    public static getValidator(): Validator {
        if (!this.validator) {
            this.initialize();
        }
        return this.validator;
    }

    public static validateSchema(id: SchemaId, instance: any): ValidatorResult {
        const validator = this.getValidator();
        const schema = validator.schemas[id];
        return validator.validate(instance, schema);
    }
}
