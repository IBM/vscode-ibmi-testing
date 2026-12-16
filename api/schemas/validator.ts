import { Validator, ValidatorResult } from "jsonschema";
import testingLocalSchema from "./testing.local.json";
import testingQsysSchema from "./testing.qsys.json";

export enum SchemaId {
    testingLocal = '/testingLocal',
    testingQsys = '/testingQsys'
}

export class SchemaValidator {
    private static validator: Validator;

    public static initialize() {
        this.validator = new Validator();
        const testingLocal = { ...testingLocalSchema, id: SchemaId.testingLocal };
        this.validator.addSchema(testingLocal);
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
