"use client";
import {MicrosoftAdminAccess} from "../../components/MicrosoftAdminAccess";
import {apiBase} from "../../lib/api";
export default function Page(){return <MicrosoftAdminAccess apiBase={apiBase()} />;}
